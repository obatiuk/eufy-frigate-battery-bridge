// Verify: Home Assistant webhook notifications, payload serialization, and HTTP/network failure handling
// in src/adapters/notifier/ha-webhook.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for Home Assistant webhook notifications, payload serialization, and HTTP/network
 * failure handling (src/adapters/notifier/ha-webhook.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');
const {withFreshSrcModules} = require('../../../helpers/fresh-modules');
const {installDefaultFetchStub} = require('../../../helpers/service-mocks');
const {log} = require('../../../../src/infra/logger');
const {Camera} = require('../../../../src/domain/camera');
const {HaWebhookNotifier, notifyHA} = require('../../../../src/adapters/notifier/ha-webhook');
const {assertNotifierContract} = require('./contract.test');

installDefaultFetchStub();

describe('Home Assistant Webhook Notifier (src/adapters/notifier/ha-webhook.js)', () => {
  it('Verify: HaWebhookNotifier satisfies the Notifier contract and reports enabled state', async () => {
    const cam = new Camera({serial: 'T8214T1111111111', name: 'side_gate', title: 'Side Gate'});
    /** @type {Array<{ url: unknown, body: unknown }>} */
    const sent = [];
    const disabled = new HaWebhookNotifier({webhookUrl: ''});
    const enabled = new HaWebhookNotifier({
      webhookUrl: 'http://homeassistant.local:8123/api/webhook/instance',
      fetchFn: /** @type {typeof fetch} */ (
        async (url, opts = {}) => {
          sent.push({url, body: JSON.parse(String(opts.body || '{}'))});
          return /** @type {Response} */ (/** @type {unknown} */ ({ok: true, status: 200}));
        }
      ),
    });

    assertNotifierContract(() => disabled);
    assertNotifierContract(() => enabled);
    assert.equal(disabled.isEnabled(), false);
    assert.equal(enabled.isEnabled(), true);
    assert.equal(await disabled.notify(cam), false);
    assert.equal(await enabled.notify(cam, {event_id: 'evt-42'}), true);
    assert.deepEqual(sent, [
      {
        url: 'http://homeassistant.local:8123/api/webhook/instance',
        body: {
          camera: 'side_gate',
          title: 'Side Gate',
          label: '',
          event_id: 'evt-42',
        },
      },
    ]);
  });

  it(
    'posts Home Assistant webhook payloads on event trigger and after Frigate event creation ' +
      'when ha_webhook is configured',
    async () => {
      // Verify: posts Home Assistant webhook payloads on event trigger and after Frigate event creation when
      // ha_webhook is configured.
      const cam = new Camera({serial: 'T8214T2222222222', name: 'doorbell', title: 'Front Doorbell'});
      cam.getEventFiling().setLabel('person');
      cam.getEventFiling().setPerson('Alice');

      /** @type {Array<{ url: unknown, body: unknown }>} */
      const postedBodies = [];
      const origFetch = global.fetch;

      global.fetch = /** @type {typeof fetch} */ (
        async (url, opts = {}) => {
          postedBodies.push({url, body: JSON.parse(String(opts.body || '{}'))});
          return /** @type {Response} */ (/** @type {unknown} */ ({ok: true, status: 200}));
        }
      );

      try {
        // Verify notifyHA resolves to false when webhookUrl is empty and true when the POST succeeds.
        const emptyResult = await notifyHA(cam, {}, '');
        assert.equal(emptyResult, false);
        assert.equal(postedBodies.length, 0, 'Must not send webhook when ha_webhook is empty');

        const webhookUrl = 'http://homeassistant.local:8123/api/webhook/eufy_bridge';
        const firstSent = await notifyHA(cam, {}, webhookUrl);
        const secondSent = await notifyHA(cam, {event_id: '1793927229.123-abc', review_id: 'rev-999'}, webhookUrl);
        assert.equal(firstSent, true);
        assert.equal(secondSent, true);
      } finally {
        global.fetch = origFetch;
      }

      assert.equal(postedBodies.length, 2);
      assert.deepEqual(postedBodies[0], {
        url: 'http://homeassistant.local:8123/api/webhook/eufy_bridge',
        body: {
          camera: 'doorbell',
          title: 'Front Doorbell',
          label: 'person',
          person: 'Alice',
        },
      });
      assert.deepEqual(postedBodies[1], {
        url: 'http://homeassistant.local:8123/api/webhook/eufy_bridge',
        body: {
          camera: 'doorbell',
          title: 'Front Doorbell',
          label: 'person',
          person: 'Alice',
          event_id: '1793927229.123-abc',
          review_id: 'rev-999',
        },
      });
    }
  );

  it('logs warnings and returns false when the Home Assistant webhook returns non-2xx or rejects', async () => {
    // Verify: notifyHA truncates non-2xx response snippets to <= 1024 chars, catches network errors, and returns false.
    const cam = new Camera({serial: 'T8214T3333333333', name: 'porch_doorbell', title: 'Porch Doorbell'});
    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    const origFetch = global.fetch;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));

    try {
      global.fetch = /** @type {typeof fetch} */ (
        async () =>
          /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: false,
              status: 502,
              async text() {
                return '  bad gateway ' + 'x'.repeat(1200) + '  ';
              },
            })
          )
      );
      const badStatus = await notifyHA(cam, {}, 'http://192.0.2.20:8123/api/webhook/test');
      assert.equal(badStatus, false);
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].includes('HTTP 502: bad gateway'), true);
      assert.equal(warnings[0].length <= 1060, true);

      global.fetch = async () => {
        throw new Error('connect ECONNREFUSED 192.0.2.20:8123');
      };
      const netErr = await notifyHA(cam, {}, 'http://192.0.2.20:8123/api/webhook/test');
      assert.equal(netErr, false);
      assert.equal(warnings.length, 2);
      assert.equal(warnings[1].includes('ECONNREFUSED'), true);
    } finally {
      log.warn = origWarn;
      global.fetch = origFetch;
    }
  });

  it(
    'Verify: passes POST JSON headers and AbortSignal timeout override/fallback, ' +
      'handles missing/rejecting response.text(), and falls back to cfg.ha_webhook_url',
    async (t) => {
      const cam = new Camera({serial: 'T8214T4444444444', name: 'back_gate', title: 'Back Gate'});
      /** @type {Array<{ url: unknown, init: RequestInit }>} */
      const calls = [];
      const timeoutSpy = t.mock.method(AbortSignal, 'timeout');
      /** @type {typeof fetch} */
      const capturingFetch = async (url, init = {}) => {
        calls.push({url, init});
        return /** @type {Response} */ (/** @type {unknown} */ ({ok: true, status: 200}));
      };

      const customTimeout = new HaWebhookNotifier({
        webhookUrl: 'http://ha.local:8123/api/webhook/custom',
        timeoutMs: 1234,
        fetchFn: capturingFetch,
      });
      assert.equal(await customTimeout.notify(cam), true);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].init.method, 'POST');
      assert.deepEqual(calls[0].init.headers, {'Content-Type': 'application/json'});
      assert.ok(calls[0].init.signal instanceof AbortSignal);
      assert.equal(timeoutSpy.mock.calls[0].arguments[0], 1234);

      const zeroTimeout = new HaWebhookNotifier({
        webhookUrl: 'http://ha.local:8123/api/webhook/zero',
        timeoutMs: 0,
        fetchFn: capturingFetch,
      });
      const negTimeout = new HaWebhookNotifier({
        webhookUrl: 'http://ha.local:8123/api/webhook/neg',
        timeoutMs: -50,
        fetchFn: capturingFetch,
      });
      assert.equal(await zeroTimeout.notify(cam), true);
      assert.equal(await negTimeout.notify(cam), true);
      assert.equal(timeoutSpy.mock.calls[1].arguments[0], 5000);
      assert.equal(timeoutSpy.mock.calls[2].arguments[0], 5000);

      /** @type {string[]} */
      const warnings = [];
      const origWarn = log.warn;
      log.warn = (_scope, ...args) => warnings.push(args.join(' '));
      try {
        const missingTextNotifier = new HaWebhookNotifier({
          webhookUrl: 'http://ha.local:8123/api/webhook/missing-text',
          fetchFn: /** @type {typeof fetch} */ (
            async () => /** @type {Response} */ (/** @type {unknown} */ ({ok: false, status: 503}))
          ),
        });
        assert.equal(await missingTextNotifier.notify(cam), false);
        assert.equal(warnings[0], 'HA webhook failed (HTTP 503)');

        const rejectingTextNotifier = new HaWebhookNotifier({
          webhookUrl: 'http://ha.local:8123/api/webhook/reject-text',
          fetchFn: /** @type {typeof fetch} */ (
            async () =>
              /** @type {Response} */ (
                /** @type {unknown} */ ({
                  ok: false,
                  status: 504,
                  async text() {
                    throw new Error('body stream broken');
                  },
                })
              )
          ),
        });
        assert.equal(await rejectingTextNotifier.notify(cam), false);
        assert.equal(warnings[1], 'HA webhook failed (HTTP 504)');
      } finally {
        log.warn = origWarn;
      }

      const origFetch = global.fetch;
      /** @type {unknown[]} */
      const envUrls = [];
      try {
        await withFreshSrcModules({HA_WEBHOOK_URL: 'http://ha.local:8123/api/webhook/from_cfg'}, async () => {
          global.fetch = /** @type {typeof fetch} */ (
            async (url) => {
              envUrls.push(url);
              return /** @type {Response} */ (/** @type {unknown} */ ({ok: true, status: 200}));
            }
          );
          const isolated = /** @type {typeof import('../../../../src/adapters/notifier/ha-webhook')} */ (
            require('../../../../src/adapters/notifier/ha-webhook')
          );
          const cfgNotifier = new isolated.HaWebhookNotifier({fetchFn: capturingFetch});
          assert.equal(cfgNotifier.isEnabled(), true);
          assert.equal(await cfgNotifier.notify(cam), true);
          assert.equal(calls[calls.length - 1].url, 'http://ha.local:8123/api/webhook/from_cfg');
          assert.equal(await isolated.notifyHA(cam), true);
          assert.deepEqual(envUrls, ['http://ha.local:8123/api/webhook/from_cfg']);
        });
      } finally {
        global.fetch = origFetch;
      }
    }
  );
});
