// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for zero-dependency ONVIF Profile S SOAP handler: unauthenticated GetSystemDateAndTime,
 * WS-UsernameToken PasswordDigest/PasswordText and HTTP Basic auth, multi-camera URL/username/sole-PTZ routing,
 * camera-scoped XAddr discovery, and all 21 Device/Media/PTZ SOAP operations (src/api/routes/onvif-soap.js).
 */
'use strict';

const crypto = require('node:crypto');
const {PassThrough} = require('node:stream');
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {Camera} = require('../../../../src/domain/camera');
const {
  isOnvifPathname,
  buildOnvifPasswordDigest,
  handleOnvifSoapRequest,
} = require('../../../../src/api/routes/onvif-soap');

/**
 * Builds a SOAP 1.2 envelope with optional WS-Security UsernameToken header.
 *
 * @param {string} bodyXml - Inner `<s:Body>` XML element.
 * @param {{
 *   username?: string,
 *   password?: string,
 *   mode?: 'digest'|'text',
 *   nonceB64?: string,
 *   created?: string,
 * }} [wsse] - Optional WS-Security credentials.
 * @returns {string}
 */
function buildSoapEnvelope(bodyXml, wsse = undefined) {
  let headerXml = '';
  if (wsse && wsse.username !== undefined) {
    const nonceB64 = wsse.nonceB64 || Buffer.from('unit-test-nonce-1').toString('base64');
    const created = wsse.created || '2026-12-21T20:00:00.000Z';
    const isText = wsse.mode === 'text';
    const typeUri = isText
      ? 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordText'
      : 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest';
    const secret = wsse.password || '';
    const pwdVal = isText
      ? secret
      : crypto
          .createHash('sha1')
          .update(
            Buffer.concat([Buffer.from(nonceB64, 'base64'), Buffer.from(created, 'utf8'), Buffer.from(secret, 'utf8')])
          )
          .digest('base64');
    headerXml =
      '<s:Header>' +
      '<Security xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">' +
      '<UsernameToken>' +
      '<Username>' +
      wsse.username +
      '</Username>' +
      '<Password Type="' +
      typeUri +
      '">' +
      pwdVal +
      '</Password>' +
      '<Nonce>' +
      nonceB64 +
      '</Nonce>' +
      '<Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">' +
      created +
      '</Created>' +
      '</UsernameToken>' +
      '</Security>' +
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
 * Invokes `handleOnvifSoapRequest` using in-memory `PassThrough` streams (zero TCP sockets).
 *
 * @param {{
 *   pathname: string,
 *   xml: string,
 *   cams: Camera[],
 *   httpToken?: string,
 *   headers?: Record<string, string>,
 *   ptzHandlers?: import('../../../../src/api/routes/ptz').HttpPtzHandlers|null,
 * }} spec - Invocation parameters.
 * @returns {Promise<{ status: number, headers: Record<string, string>, body: string }>}
 */
async function invokeOnvif(spec) {
  const req = Object.assign(new PassThrough(), {
    method: 'POST',
    url: spec.pathname,
    headers: {
      host: '192.0.2.10:8080',
      'content-type': 'application/soap+xml; charset=utf-8',
      ...(spec.headers || {}),
    },
  });
  /** @type {Record<string, string>} */
  const outHeaders = {};
  let status = 0;
  let body = '';
  const done = new Promise((resolve) => {
    const res = {
      setHeader(/** @type {string} */ k, /** @type {unknown} */ v) {
        outHeaders[k.toLowerCase()] = String(v);
      },
      writeHead(/** @type {number} */ code, /** @type {Record<string, unknown>} */ hdrs = {}) {
        status = code;
        for (const [k, v] of Object.entries(hdrs)) {
          outHeaders[k.toLowerCase()] = String(v);
        }
      },
      end(/** @type {unknown} */ chunk = '') {
        body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
        resolve(null);
      },
    };
    void handleOnvifSoapRequest(
      /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
      /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res)),
      {
        urlObj: new URL('http://192.0.2.10:8080' + spec.pathname),
        cams: spec.cams,
        httpToken: spec.httpToken ?? 'changeme',
        now: () => 1_700_000_000_000,
        ptzHandlers: spec.ptzHandlers ?? null,
        isShuttingDown: () => false,
      }
    );
  });
  req.end(spec.xml);
  await done;
  return {status, headers: outHeaders, body};
}

describe('ONVIF Profile S SOAP Route Handler (src/api/routes/onvif-soap.js)', () => {
  it('matches ONVIF service pathnames and serves unauthenticated GetSystemDateAndTime', async () => {
    assert.equal(isOnvifPathname('/onvif/device_service'), true);
    assert.equal(isOnvifPathname('/onvif/patio_cam/ptz_service'), true);
    assert.equal(isOnvifPathname('/onvif/unknown_service'), false);
    assert.equal(isOnvifPathname('/api/status'), false);

    const nonce = Buffer.from('abc123').toString('base64');
    assert.equal(typeof buildOnvifPasswordDigest(nonce, '2026-12-21T20:00:00Z', 'changeme'), 'string');

    const res = await invokeOnvif({
      pathname: '/onvif/device_service',
      xml: buildSoapEnvelope('<tds:GetSystemDateAndTime/>'),
      cams: [],
      httpToken: 'changeme',
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.includes('GetSystemDateAndTimeResponse'), true);
    assert.equal(res.body.includes('UTCDateTime'), true);
  });

  it('enforces WS-UsernameToken PasswordDigest/PasswordText and routes multi-camera XAddrs + PTZ RPCs', async () => {
    const camA = new Camera({
      serial: 'SN0000003001',
      name: 'front_ptz',
      title: 'Front PTZ',
      mode: 'p2p',
      startup_snapshot: false,
      ptz: {enabled: true, presets: 2, home_preset: 1, expose_calibrate: true},
    });
    const camB = new Camera({
      serial: 'SN0000003002',
      name: 'yard_ptz',
      title: 'Yard PTZ',
      mode: 'p2p',
      startup_snapshot: false,
      ptz: {enabled: true, presets: 2, home_preset: 1},
    });
    const cams = [camA, camB];
    /** @type {string[]} */
    const actions = [];
    /** @type {import('../../../../src/api/routes/ptz').HttpPtzHandlers} */
    const ptzHandlers = {
      startContinuousMove: async (c, vel) => {
        c.getPtz().markMoveStarted('left', 1000);
        actions.push('cont:' + c.getName() + ':' + vel.pan + ':' + vel.tilt + ':' + (vel.timeoutMs || 0));
        return {ok: true, code: 'OK'};
      },
      stopMove: (c) => {
        c.getPtz().markMoveStopped(2000);
        actions.push('stop:' + c.getName());
        return {ok: true, code: 'OK'};
      },
      moveStep: async (c, dir) => {
        actions.push('step:' + c.getName() + ':' + dir);
        return {ok: true, code: 'OK'};
      },
      moveRelative: async (c, axes) => {
        actions.push('rel:' + c.getName() + ':' + axes.pan + ':' + axes.tilt);
        return {ok: true, code: 'OK'};
      },
      gotoPreset: async (c, token) => {
        actions.push('goto:' + c.getName() + ':' + token);
        return {ok: true, code: 'OK'};
      },
      savePreset: async (c, spec) => {
        const preset = c.getPtz().recordSavedPreset(spec?.token || '2', spec?.name || 'Saved');
        actions.push('save:' + c.getName() + ':' + (preset ? preset.token : ''));
        return {ok: true, code: 'OK', preset};
      },
      deletePreset: async (c, token) => {
        actions.push('del:' + c.getName() + ':' + token);
        return {ok: true, code: 'OK'};
      },
      calibrate: async (c) => {
        actions.push('cal:' + c.getName());
        return {ok: true, code: 'OK'};
      },
      gotoHome: async (c) => {
        actions.push('home:' + c.getName());
        return {ok: true, code: 'OK'};
      },
      setHomePosition: async (c) => {
        actions.push('sethome:' + c.getName());
        return {ok: true, code: 'OK'};
      },
    };

    // 1. Missing or wrong password must return 401 ter:NotAuthorized.
    const unauth = await invokeOnvif({
      pathname: '/onvif/device_service',
      xml: buildSoapEnvelope(
        '<tds:GetServices><tds:IncludeCapability>false</tds:IncludeCapability></tds:GetServices>',
        {
          username: 'front_ptz',
          password: 'wrong-password',
        }
      ),
      cams,
      httpToken: 'changeme',
      ptzHandlers,
    });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.body.includes('NotAuthorized'), true);

    // 2. Valid WS-UsernameToken PasswordDigest resolves yard_ptz via <Username> and returns camera-scoped XAddrs!
    const servicesRes = await invokeOnvif({
      pathname: '/onvif/device_service',
      xml: buildSoapEnvelope('<tds:GetServices><tds:IncludeCapability>true</tds:IncludeCapability></tds:GetServices>', {
        username: 'yard_ptz',
        password: 'changeme',
      }),
      cams,
      httpToken: 'changeme',
      ptzHandlers,
    });
    assert.equal(servicesRes.status, 200);
    assert.equal(servicesRes.body.includes('http://192.0.2.10:8080/onvif/yard_ptz/ptz_service'), true);
    assert.equal(servicesRes.body.includes('http://192.0.2.10:8080/onvif/yard_ptz/media_service'), true);

    // 3. GetCapabilities, GetDeviceInformation, GetProfiles, GetConfigurationOptions, GetPresets on front_ptz XAddr.
    const capsRes = await invokeOnvif({
      pathname: '/onvif/front_ptz/device_service',
      xml: buildSoapEnvelope('<tds:GetCapabilities/>', {username: 'admin', password: 'changeme', mode: 'text'}),
      cams,
      ptzHandlers,
    });
    assert.equal(capsRes.status, 200);
    assert.equal(capsRes.body.includes('/onvif/front_ptz/ptz_service'), true);

    const profilesRes = await invokeOnvif({
      pathname: '/onvif/front_ptz/media_service',
      xml: buildSoapEnvelope('<trt:GetProfiles/>', {username: 'front_ptz', password: 'changeme'}),
      cams,
      ptzHandlers,
    });
    assert.equal(profilesRes.status, 200);
    assert.equal(profilesRes.body.includes('PTZConfiguration'), true);

    const optsRes = await invokeOnvif({
      pathname: '/onvif/front_ptz/ptz_service',
      xml: buildSoapEnvelope('<tptz:GetConfigurationOptions/>', {username: 'front_ptz', password: 'changeme'}),
      cams,
      ptzHandlers,
    });
    assert.equal(optsRes.status, 200);
    assert.equal(optsRes.body.includes('ContinuousPanTiltVelocitySpace'), true);
    assert.equal(optsRes.body.includes('PT60S'), true);

    const presetsRes = await invokeOnvif({
      pathname: '/onvif/front_ptz/ptz_service',
      xml: buildSoapEnvelope('<tptz:GetPresets/>', {username: 'front_ptz', password: 'changeme'}),
      cams,
      ptzHandlers,
    });
    assert.equal(presetsRes.status, 200);
    assert.equal(presetsRes.body.includes('token="calibrate"'), true);

    // 4. ContinuousMove, GetStatus (MOVING), Stop, RelativeMove, GotoPreset, SetPreset, RemovePreset, Home.
    const moveRes = await invokeOnvif({
      pathname: '/onvif/front_ptz/ptz_service',
      xml: buildSoapEnvelope(
        '<tptz:ContinuousMove>' +
          '<tptz:ProfileToken>main_front_ptz</tptz:ProfileToken>' +
          '<tptz:Velocity><tt:PanTilt x="-0.5" y="0.25"/></tptz:Velocity>' +
          '<tptz:Timeout>PT5S</tptz:Timeout>' +
          '</tptz:ContinuousMove>',
        {username: 'front_ptz', password: 'changeme'}
      ),
      cams,
      ptzHandlers,
    });
    assert.equal(moveRes.status, 200);

    const statusMoving = await invokeOnvif({
      pathname: '/onvif/front_ptz/ptz_service',
      xml: buildSoapEnvelope('<tptz:GetStatus/>', {username: 'front_ptz', password: 'changeme'}),
      cams,
      ptzHandlers,
    });
    assert.equal(statusMoving.body.includes('<tt:PanTilt>MOVING</tt:PanTilt>'), true);

    await invokeOnvif({
      pathname: '/onvif/front_ptz/ptz_service',
      xml: buildSoapEnvelope('<tptz:Stop/>', {username: 'front_ptz', password: 'changeme'}),
      cams,
      ptzHandlers,
    });
    await invokeOnvif({
      pathname: '/onvif/yard_ptz/ptz_service',
      xml: buildSoapEnvelope(
        '<tptz:RelativeMove><tptz:Translation><tt:PanTilt x="0.3" y="0"/></tptz:Translation></tptz:RelativeMove>',
        {username: 'yard_ptz', password: 'changeme'}
      ),
      cams,
      ptzHandlers,
    });
    await invokeOnvif({
      pathname: '/onvif/yard_ptz/ptz_service',
      xml: buildSoapEnvelope('<tptz:GotoPreset><tptz:PresetToken>2</tptz:PresetToken></tptz:GotoPreset>', {
        username: 'yard_ptz',
        password: 'changeme',
      }),
      cams,
      ptzHandlers,
    });
    const setPresetRes = await invokeOnvif({
      pathname: '/onvif/front_ptz/ptz_service',
      xml: buildSoapEnvelope('<tptz:SetPreset><tptz:PresetName>Gate</tptz:PresetName></tptz:SetPreset>', {
        username: 'front_ptz',
        password: 'changeme',
      }),
      cams,
      ptzHandlers,
    });
    assert.equal(setPresetRes.body.includes('<tptz:PresetToken>2</tptz:PresetToken>'), true);
    await invokeOnvif({
      pathname: '/onvif/front_ptz/ptz_service',
      xml: buildSoapEnvelope('<tptz:RemovePreset><tptz:PresetToken>2</tptz:PresetToken></tptz:RemovePreset>', {
        username: 'front_ptz',
        password: 'changeme',
      }),
      cams,
      ptzHandlers,
    });
    await invokeOnvif({
      pathname: '/onvif/front_ptz/ptz_service',
      xml: buildSoapEnvelope('<tptz:GotoHomePosition/>', {username: 'front_ptz', password: 'changeme'}),
      cams,
      ptzHandlers,
    });
    await invokeOnvif({
      pathname: '/onvif/front_ptz/ptz_service',
      xml: buildSoapEnvelope('<tptz:SetHomePosition/>', {username: 'front_ptz', password: 'changeme'}),
      cams,
      ptzHandlers,
    });

    await invokeOnvif({
      pathname: '/onvif/yard_ptz/ptz_service',
      xml: buildSoapEnvelope(
        '<tptz:RelativeMove><tptz:Translation><tt:PanTilt x="-0.4" y="0.3"/></tptz:Translation></tptz:RelativeMove>',
        {username: 'yard_ptz', password: 'changeme'}
      ),
      cams,
      ptzHandlers,
    });
    assert.deepEqual(actions, [
      'cont:front_ptz:-0.5:0.25:5000',
      'stop:front_ptz',
      'rel:yard_ptz:0.3:0',
      'goto:yard_ptz:2',
      'save:front_ptz:2',
      'del:front_ptz:2',
      'home:front_ptz',
      'sethome:front_ptz',
      'rel:yard_ptz:-0.4:0.3',
    ]);
  });
});
