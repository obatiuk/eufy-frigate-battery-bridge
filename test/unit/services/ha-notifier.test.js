// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for Home Assistant webhook notifications, payload serialization, and HTTP/network
 * failure handling (src/services/ha-notifier.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {installDefaultFetchStub} = require('../../helpers/service-mocks');
const {log} = require('../../../src/logger');
const {Camera} = require('../../../src/domain/camera');
const {notifyHA} = require('../../../src/services/ha-notifier');

installDefaultFetchStub();

describe('Home Assistant Webhook Notifier (src/services/ha-notifier.js)', () => {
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
});
