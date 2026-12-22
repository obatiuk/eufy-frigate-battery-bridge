// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Integration test IT-06: real loopback TCP 127.0.0.1:0 single-port multi-camera ONVIF Profile S SOAP
 * and POST /api/ptz/:camera integration (src/api/routes/onvif-soap.js, src/api/routes/ptz.js, src/session/ptz.js).
 */
'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const {after, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {installDefaultFetchStub, restoreFetchStub} = require('../helpers/service-mocks');
const {EufyPlatform} = require('../../src/adapters/eufy/contract');
const {Camera} = require('../../src/domain/camera');
const {createSessionManager, resetOrchestratorContext, stopMove} = require('../../src/session');
const {createHttpRequestHandler} = require('../../src/api/http-server');
const {buildHttpServerHooks} = require('../../src/app/bootstrap');

const LOOPBACK_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 15;
const POST_STOP_SETTLE_CHECK_MS = 320;
const NOOP = () => {};
const DIGEST_TYPE_URI =
  'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest';

installDefaultFetchStub();
after(() => {
  restoreFetchStub();
});

/**
 * Polls `predicate` until truthy or rejects after `timeoutMs`.
 *
 * @param {() => boolean} predicate - Condition to satisfy.
 * @param {string} label - Diagnostic description on timeout.
 * @param {number} [timeoutMs=LOOPBACK_TIMEOUT_MS] - Max wait duration in milliseconds.
 * @returns {Promise<void>}
 */
async function waitForCondition(predicate, label, timeoutMs = LOOPBACK_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for ' + label);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

/**
 * Builds a SOAP 1.2 envelope with an optional WS-Security `#PasswordDigest` `<UsernameToken>` header.
 *
 * @param {string} bodyXml - Inner `<s:Body>` payload XML.
 * @param {{ username?: string, password?: string }} [auth] - Optional WS-UsernameToken credentials.
 * @returns {string}
 */
function buildSoapEnvelope(bodyXml, auth) {
  let headerXml = '';
  if (auth && auth.username) {
    const nonceBytes = Buffer.from('0123456789abcdef', 'utf8');
    const nonceB64 = nonceBytes.toString('base64');
    const created = '2026-12-21T21:00:00.000Z';
    const digest = crypto
      .createHash('sha1')
      .update(Buffer.concat([nonceBytes, Buffer.from(created, 'utf8'), Buffer.from(auth.password || '', 'utf8')]))
      .digest('base64');
    headerXml =
      '<s:Header>' +
      '<wsse:Security xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" ' +
      'xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">' +
      '<wsse:UsernameToken>' +
      '<wsse:Username>' +
      auth.username +
      '</wsse:Username>' +
      '<wsse:Password Type="' +
      DIGEST_TYPE_URI +
      '">' +
      digest +
      '</wsse:Password>' +
      '<wsse:Nonce>' +
      nonceB64 +
      '</wsse:Nonce>' +
      '<wsu:Created>' +
      created +
      '</wsu:Created>' +
      '</wsse:UsernameToken>' +
      '</wsse:Security>' +
      '</s:Header>';
  }
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" ' +
    'xmlns:tds="http://www.onvif.org/ver10/device/wsdl" ' +
    'xmlns:trt="http://www.onvif.org/ver10/media/wsdl" ' +
    'xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl" ' +
    'xmlns:tt="http://www.onvif.org/ver10/schema">' +
    headerXml +
    '<s:Body>' +
    bodyXml +
    '</s:Body>' +
    '</s:Envelope>'
  );
}

/**
 * Issues a real loopback HTTP request against `127.0.0.1:<port>` (or full `http://127.0.0.1:<port>/...` URL).
 *
 * @param {number} port - Bound loopback TCP port.
 * @param {{
 *   method?: string,
 *   target: string,
 *   body?: string,
 *   contentType?: string,
 *   headers?: Record<string, string>,
 * }} spec - Request options.
 * @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, body: string }>}
 */
function sendLoopbackHttp(port, spec) {
  return new Promise((resolve, reject) => {
    const parsed = spec.target.startsWith('http://') ? new URL(spec.target) : null;
    const reqPath = parsed ? parsed.pathname + parsed.search : spec.target;
    const body = spec.body || '';
    /** @type {Record<string, string|number>} */
    const reqHeaders = {
      Host: '127.0.0.1:' + String(port),
      Connection: 'close',
    };
    if (body) {
      reqHeaders['Content-Type'] = spec.contentType || 'application/soap+xml; charset=utf-8';
      reqHeaders['Content-Length'] = Buffer.byteLength(body);
    }
    if (spec.headers) {
      Object.assign(reqHeaders, spec.headers);
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: spec.method || 'POST',
        path: reqPath,
        timeout: LOOPBACK_TIMEOUT_MS,
        headers: reqHeaders,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          resolve({status: res.statusCode || 0, headers: res.headers, body: raw});
        });
      }
    );
    req.once('timeout', () => {
      req.destroy(new Error('Loopback request timed out: ' + reqPath));
    });
    req.once('error', reject);
    if (body) {
      req.write(body);
    }
    req.end();
  });
}

class ScriptedPtzPlatform extends EufyPlatform {
  constructor() {
    super(
      Object.freeze({
        supportsRtsp: false,
        supportsBackfillQuery: false,
        supportsSpotlightControl: false,
        supportsPowerModeSync: false,
        supportsStreamingQualitySync: false,
        supportsStationRecycle: false,
        supportsFaceRecognition: false,
        supportsVersionCheck: false,
        supportsPtzControl: true,
      })
    );
    /** @type {string[]} */
    this.wokenSerials = [];
    /** @type {Array<{ serial: string, direction: string }>} */
    this.moves = [];
    /** @type {Array<{ serial: string, token: string }>} */
    this.presets = [];
    /** @type {string[]} */
    this.calibrations = [];
  }
  async start() {}
  async stop() {}
  isReady() {
    return true;
  }
  isInitialTelemetryLoaded() {
    return true;
  }
  isSettledForEvents() {
    return true;
  }
  canRunStartupProbeNow() {
    return true;
  }
  isCloudDriverOffline() {
    return false;
  }
  noteActivity() {}
  async recordWakeTimeout() {}
  isConnectionRecycling() {
    return false;
  }
  async recoverConnection() {
    return false;
  }
  onCameraConnectivity() {}
  scheduleReconnect() {}
  async startLiveStream(/** @type {Camera} */ cam) {
    this.wokenSerials.push(cam.getSerial());
    return Object.freeze({ok: true});
  }
  async stopLiveStream() {
    return Object.freeze({ok: true});
  }
  async prepareP2pRetry() {}
  async refreshCameraProperties() {}
  async refreshAllTelemetry() {}
  async ptzMove(/** @type {Camera} */ cam, /** @type {string} */ direction) {
    this.moves.push({serial: cam.getSerial(), direction});
    return Object.freeze({ok: true});
  }
  async ptzGotoPreset(/** @type {Camera} */ cam, /** @type {string} */ token) {
    this.presets.push({serial: cam.getSerial(), token});
    return Object.freeze({ok: true});
  }
  async ptzSavePreset() {
    return Object.freeze({ok: true});
  }
  async ptzDeletePreset() {
    return Object.freeze({ok: true});
  }
  async ptzCalibrate(/** @type {Camera} */ cam) {
    this.calibrations.push(cam.getSerial());
    return Object.freeze({ok: true});
  }
}

describe('Loopback ONVIF Profile S & PTZ HTTP Integration (src/api/routes/onvif-soap.js)', () => {
  it(
    'IT-06: Loopback 127.0.0.1:0 Multi-Camera ONVIF Profile S SOAP & POST /api/ptz/:camera ' +
      '(src/api/routes/onvif-soap.js)',
    async () => {
      const nursery = new Camera({
        serial: 'SN0000000601',
        station_serial: 'SN0000000600',
        name: 'nursery',
        title: 'Nursery Pan Tilt',
        mode: 'p2p',
        ptz: {
          enabled: true,
          step_ms: 250,
          max_steps: 6,
          presets: 4,
          home_preset: 1,
          expose_calibrate: true,
        },
      });
      const playroom = new Camera({
        serial: 'SN0000000602',
        station_serial: 'SN0000000610',
        name: 'playroom',
        title: 'Playroom Pan Tilt',
        mode: 'p2p',
        ptz: {
          enabled: true,
          step_ms: 250,
          max_steps: 6,
          presets: 3,
        },
      });
      nursery.applyTelemetryProperties({state: 1, battery: 92}, false, 10_000);
      playroom.applyTelemetryProperties({state: 1, battery: 88}, false, 10_000);

      const cams = [nursery, playroom];
      const bySerial = new Map([
        [nursery.getSerial(), nursery],
        [playroom.getSerial(), playroom],
      ]);
      const platform = new ScriptedPtzPlatform();
      const sessionManager = createSessionManager({
        cams,
        bySerial,
        isShuttingDown: () => false,
        platform,
        notifier: null,
        frigate: {
          bindFrigateClientHooks: NOOP,
          bindFrigateMasksHooks: NOOP,
          syncFrigateMotionMasks: async () => {},
          handleEncoderReconnectMaskSync: NOOP,
          frigateEvent: NOOP,
          isFrigateCameraIdle: async () => 'idle',
          checkPeriodicMaskSync: NOOP,
        },
        go2rtc: null,
        detection: null,
        media: {
          bindDecoderStopHandler: NOOP,
          bindRtspDropHandler: NOOP,
          bindEncoderHooks: NOOP,
          startEncoder: NOOP,
          stopEncoder: () => false,
          resumeOfflineEncoder: () => false,
          pushFrameToEncoder: NOOP,
          seedOfflineCameraSnapshot: () => 'online',
          seedOfflineCameraSnapshots: NOOP,
          startRtspDecoder: NOOP,
          stopDecoder: async () => {},
          onVideo: NOOP,
          onAudio: NOOP,
          flushDecoderInput: NOOP,
          renderCameraCards: NOOP,
          offlineSnapshotSeedMs: 1500,
        },
      });
      sessionManager.attach();

      const server = http.createServer(
        createHttpRequestHandler(cams, {
          ...buildHttpServerHooks(cams),
          httpToken: 'changeme',
        })
      );
      await /** @type {Promise<void>} */ (new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve())));
      const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;

      try {
        // 1. Pre-auth GetSystemDateAndTime succeeds unauthenticated per ONVIF Core Specification
        const timeRes = await sendLoopbackHttp(port, {
          target: '/onvif/device_service',
          body: buildSoapEnvelope('<tds:GetSystemDateAndTime/>'),
        });
        assert.equal(timeRes.status, 200);
        assert.equal(timeRes.body.includes('GetSystemDateAndTimeResponse'), true);

        // 2. WS-UsernameToken PasswordDigest auth rejects missing and bad passwords on GetServices
        const noAuthRes = await sendLoopbackHttp(port, {
          target: '/onvif/device_service',
          body: buildSoapEnvelope(
            '<tds:GetServices><tds:IncludeCapability>false</tds:IncludeCapability></tds:GetServices>'
          ),
        });
        assert.equal(noAuthRes.status, 401);
        assert.equal(noAuthRes.body.includes('ter:NotAuthorized'), true);

        const badDigestRes = await sendLoopbackHttp(port, {
          target: '/onvif/device_service',
          body: buildSoapEnvelope(
            '<tds:GetServices><tds:IncludeCapability>false</tds:IncludeCapability></tds:GetServices>',
            {username: 'nursery', password: 'wrong-secret'}
          ),
        });
        assert.equal(badDigestRes.status, 401);
        assert.equal(badDigestRes.body.includes('ter:NotAuthorized'), true);

        // 3. Multi-camera GetServices & GetCapabilities multiplex by Username and return camera-scoped XAddrs
        const nurseryServices = await sendLoopbackHttp(port, {
          target: '/onvif/device_service',
          body: buildSoapEnvelope(
            '<tds:GetServices><tds:IncludeCapability>false</tds:IncludeCapability></tds:GetServices>',
            {username: 'nursery', password: 'changeme'}
          ),
        });
        assert.equal(nurseryServices.status, 200);
        const nurseryMediaXAddr = 'http://127.0.0.1:' + String(port) + '/onvif/nursery/media_service';
        const nurseryPtzXAddr = 'http://127.0.0.1:' + String(port) + '/onvif/nursery/ptz_service';
        assert.equal(nurseryServices.body.includes(nurseryMediaXAddr), true);
        assert.equal(nurseryServices.body.includes(nurseryPtzXAddr), true);

        const playroomCaps = await sendLoopbackHttp(port, {
          target: '/onvif/device_service',
          body: buildSoapEnvelope('<tds:GetCapabilities><tds:Category>All</tds:Category></tds:GetCapabilities>', {
            username: 'playroom',
            password: 'changeme',
          }),
        });
        assert.equal(playroomCaps.status, 200);
        const playroomPtzXAddr = 'http://127.0.0.1:' + String(port) + '/onvif/playroom/ptz_service';
        assert.equal(playroomCaps.body.includes(playroomPtzXAddr), true);

        // 4. GetProfiles, GetConfigurationOptions, and GetPresets on camera-scoped XAddrs
        const profilesRes = await sendLoopbackHttp(port, {
          target: nurseryMediaXAddr,
          body: buildSoapEnvelope('<trt:GetProfiles/>', {username: 'onvif-client', password: 'changeme'}),
        });
        assert.equal(profilesRes.status, 200);
        assert.equal(profilesRes.body.includes('token="main_nursery"'), true);
        assert.equal(profilesRes.body.includes('token="ptzcfg_nursery"'), true);

        const optsRes = await sendLoopbackHttp(port, {
          target: nurseryPtzXAddr,
          body: buildSoapEnvelope(
            '<tptz:GetConfigurationOptions>' +
              '<tptz:ConfigurationToken>ptzcfg_nursery</tptz:ConfigurationToken>' +
              '</tptz:GetConfigurationOptions>',
            {username: 'onvif-client', password: 'changeme'}
          ),
        });
        assert.equal(optsRes.status, 200);
        assert.equal(optsRes.body.includes('VelocityGenericSpace'), true);
        assert.equal(optsRes.body.includes('<tt:Max>PT60S</tt:Max>'), true);

        const nurseryPresetsRes = await sendLoopbackHttp(port, {
          target: nurseryPtzXAddr,
          body: buildSoapEnvelope(
            '<tptz:GetPresets><tptz:ProfileToken>main_nursery</tptz:ProfileToken></tptz:GetPresets>',
            {username: 'onvif-client', password: 'changeme'}
          ),
        });
        assert.equal(nurseryPresetsRes.status, 200);
        assert.equal(nurseryPresetsRes.body.includes('token="4"'), true);
        assert.equal(nurseryPresetsRes.body.includes('token="calibrate"'), true);
        assert.equal(nurseryPresetsRes.body.includes('token="rotate360"'), true);

        const playroomPresetsRes = await sendLoopbackHttp(port, {
          target: playroomPtzXAddr,
          body: buildSoapEnvelope(
            '<tptz:GetPresets><tptz:ProfileToken>main_playroom</tptz:ProfileToken></tptz:GetPresets>',
            {username: 'onvif-client', password: 'changeme'}
          ),
        });
        assert.equal(playroomPresetsRes.status, 200);
        assert.equal(playroomPresetsRes.body.includes('token="3"'), true);
        assert.equal(playroomPresetsRes.body.includes('token="4"'), false);
        assert.equal(playroomPresetsRes.body.includes('token="calibrate"'), false);

        // 5. ContinuousMove on sleeping nursery wakes live stream, steps, reports MOVING, and Stops cleanly
        assert.equal(nursery.isSessionActive(), false);
        const moveRes = await sendLoopbackHttp(port, {
          target: nurseryPtzXAddr,
          body: buildSoapEnvelope(
            '<tptz:ContinuousMove>' +
              '<tptz:ProfileToken>main_nursery</tptz:ProfileToken>' +
              '<tptz:Velocity><tt:PanTilt x="0.6" y="0.0"/></tptz:Velocity>' +
              '<tptz:Timeout>PT5S</tptz:Timeout>' +
              '</tptz:ContinuousMove>',
            {username: 'onvif-client', password: 'changeme'}
          ),
        });
        assert.equal(moveRes.status, 200);
        assert.equal(moveRes.body.includes('ContinuousMoveResponse'), true);

        await waitForCondition(
          () => platform.moves.filter((m) => m.serial === 'SN0000000601').length >= 2,
          'wake-on-PTZ + 2 ACK-paced ContinuousMove steps on nursery'
        );
        assert.equal(nursery.isSessionActive(), true);
        assert.deepEqual(platform.wokenSerials, ['SN0000000601']);

        const movingStatusRes = await sendLoopbackHttp(port, {
          target: nurseryPtzXAddr,
          body: buildSoapEnvelope(
            '<tptz:GetStatus><tptz:ProfileToken>main_nursery</tptz:ProfileToken></tptz:GetStatus>',
            {username: 'onvif-client', password: 'changeme'}
          ),
        });
        assert.equal(movingStatusRes.status, 200);
        assert.equal(movingStatusRes.body.includes('<tt:PanTilt>MOVING</tt:PanTilt>'), true);

        const stopRes = await sendLoopbackHttp(port, {
          target: nurseryPtzXAddr,
          body: buildSoapEnvelope(
            '<tptz:Stop><tptz:ProfileToken>main_nursery</tptz:ProfileToken>' +
              '<tptz:PanTilt>true</tptz:PanTilt></tptz:Stop>',
            {username: 'onvif-client', password: 'changeme'}
          ),
        });
        assert.equal(stopRes.status, 200);
        const movesAtStop = platform.moves.filter((m) => m.serial === 'SN0000000601').length;

        const idleStatusRes = await sendLoopbackHttp(port, {
          target: nurseryPtzXAddr,
          body: buildSoapEnvelope(
            '<tptz:GetStatus><tptz:ProfileToken>main_nursery</tptz:ProfileToken></tptz:GetStatus>',
            {username: 'onvif-client', password: 'changeme'}
          ),
        });
        assert.equal(idleStatusRes.status, 200);
        assert.equal(idleStatusRes.body.includes('<tt:PanTilt>IDLE</tt:PanTilt>'), true);

        await new Promise((resolve) => setTimeout(resolve, POST_STOP_SETTLE_CHECK_MS));
        assert.equal(
          platform.moves.filter((m) => m.serial === 'SN0000000601').length,
          movesAtStop,
          'Stop must cancel scheduled step timers immediately with zero post-stop steps'
        );

        // 6. GotoPreset on sleeping playroom XAddr wakes playroom independently and executes preset 2
        assert.equal(playroom.isSessionActive(), false);
        const gotoRes = await sendLoopbackHttp(port, {
          target: playroomPtzXAddr,
          body: buildSoapEnvelope(
            '<tptz:GotoPreset>' +
              '<tptz:ProfileToken>main_playroom</tptz:ProfileToken>' +
              '<tptz:PresetToken>2</tptz:PresetToken>' +
              '</tptz:GotoPreset>',
            {username: 'onvif-client', password: 'changeme'}
          ),
        });
        assert.equal(gotoRes.status, 200);
        assert.equal(gotoRes.body.includes('GotoPresetResponse'), true);
        await waitForCondition(
          () => platform.presets.some((p) => p.serial === 'SN0000000602' && p.token === '2'),
          'wake-on-PTZ GotoPreset 2 on playroom'
        );
        assert.equal(playroom.isSessionActive(), true);

        // 7. Companion REST POST /api/ptz/:camera enforces Bearer auth and executes preset/calibrate/home
        const unauthRest = await sendLoopbackHttp(port, {
          target: '/api/ptz/nursery',
          contentType: 'application/json',
          body: JSON.stringify({action: 'preset', preset: '3'}),
        });
        assert.equal(unauthRest.status, 401);
        assert.equal(unauthRest.headers['www-authenticate'], 'Bearer');

        const presetRest = await sendLoopbackHttp(port, {
          target: '/api/ptz/nursery',
          contentType: 'application/json',
          headers: {Authorization: 'Bearer changeme'},
          body: JSON.stringify({action: 'preset', preset: '3'}),
        });
        assert.equal(presetRest.status, 200);
        const parsedPreset = JSON.parse(presetRest.body);
        assert.equal(parsedPreset.ok, true);
        assert.equal(parsedPreset.ptz.last_preset, '3');

        const calRest = await sendLoopbackHttp(port, {
          target: '/api/ptz/nursery',
          contentType: 'application/json',
          headers: {Authorization: 'Bearer changeme'},
          body: JSON.stringify({action: 'calibrate'}),
        });
        assert.equal(calRest.status, 200);
        assert.deepEqual(platform.calibrations, ['SN0000000601']);

        const homeRest = await sendLoopbackHttp(port, {
          target: '/api/ptz/nursery',
          contentType: 'application/json',
          headers: {Authorization: 'Bearer changeme'},
          body: JSON.stringify({action: 'home'}),
        });
        assert.equal(homeRest.status, 200);
        assert.equal(JSON.parse(homeRest.body).ptz.last_preset, '1');
      } finally {
        stopMove(nursery);
        stopMove(playroom);
        resetOrchestratorContext();
        server.closeAllConnections();
        await /** @type {Promise<void>} */ (new Promise((resolve) => server.close(() => resolve())));
      }
    }
  );
});
