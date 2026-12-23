/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for startup external service API version soft validation (src/infra/service-versions.js,
 * src/app/bootstrap.js, src/app/shutdown.js).
 */
'use strict';

const {afterEach, describe, it, mock} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {flushAsync} = require('../../helpers/async');
const {installDefaultFetchStub} = require('../../helpers/service-mocks');
const {log} = require('../../../src/infra/logger');
const {
  MIN_SUPPORTED_VERSIONS,
  parseSemver,
  isVersionLowerThan,
  validateEufyWsVersion,
  verifyUpstreamServiceVersions,
  stopUpstreamVersionChecks,
  resetServiceVersionChecks,
} = require('../../../src/infra/service-versions');

installDefaultFetchStub();

describe('External Service API Version Soft Validation (src/infra/service-versions.js)', () => {
  afterEach(() => {
    stopUpstreamVersionChecks();
    resetServiceVersionChecks();
    mock.timers.reset();
    installDefaultFetchStub();
  });

  it('locks actual minimum supported versions and parses semver strings accurately', () => {
    // Verify minimum supported versions reflect actual API requirements rather than tested versions,
    // and semver comparisons handle commit suffixes and multi-digit minor/patch numbers numerically.
    assert.equal(MIN_SUPPORTED_VERSIONS.FRIGATE, '0.14.0');
    assert.equal(MIN_SUPPORTED_VERSIONS.GO2RTC, '1.9.0');
    assert.equal(MIN_SUPPORTED_VERSIONS.EUFY_WS, '1.9.9');
    assert.equal(MIN_SUPPORTED_VERSIONS.EUFY_WS_SCHEMA, 18);

    const minFrigate = parseSemver('0.14.0');
    const minGo2rtc = parseSemver('1.9.0');
    const minEufyWs = parseSemver('1.9.9');
    assert.deepEqual(minFrigate, {major: 0, minor: 14, patch: 0, raw: '0.14.0'});
    assert.deepEqual(parseSemver('v1.9.14'), {major: 1, minor: 9, patch: 14, raw: 'v1.9.14'});
    assert.deepEqual(parseSemver('0.18.0-9034454'), {major: 0, minor: 18, patch: 0, raw: '0.18.0-9034454'});
    assert.deepEqual(parseSemver('1.9'), {major: 1, minor: 9, patch: 0, raw: '1.9'});
    assert.equal(parseSemver(''), null);
    assert.equal(parseSemver('dev'), null);
    assert.equal(parseSemver(null), null);

    assert.equal(isVersionLowerThan(parseSemver('0.14.0-9034454'), minFrigate), false);
    assert.equal(isVersionLowerThan(parseSemver('0.9.4-26ae608'), minFrigate), true);
    assert.equal(isVersionLowerThan(parseSemver('0.13.9-abcdef0'), minFrigate), true);
    assert.equal(isVersionLowerThan(parseSemver('1.10.0'), minGo2rtc), false);
    assert.equal(isVersionLowerThan(parseSemver('1.8.5'), minGo2rtc), true);
    assert.equal(isVersionLowerThan(parseSemver('1.9.9'), minEufyWs), false);
    assert.equal(isVersionLowerThan(parseSemver('1.9.8'), minEufyWs), true);
  });

  it('passes silently when Frigate and go2rtc meet minimum supported API versions on startup', async () => {
    // Verify Frigate >= 0.14.0 and go2rtc >= 1.9.0 produce zero startup warnings.
    /** @type {string[]} */
    const warnings = [];
    /** @type {string[]} */
    const requestedUrls = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));
    global.fetch = /** @type {typeof fetch} */ (
      async (url) => {
        const u = String(url);
        requestedUrls.push(u);
        if (u === 'http://frigate:5000/api/version') {
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async text() {
                return '0.14.0-9034454\n';
              },
            })
          );
        }
        if (u === 'http://frigate:1984/api') {
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async text() {
                return JSON.stringify({version: '1.9.0', revision: 'dfe4755', rtsp: {listen: ':8554'}});
              },
            })
          );
        }
        throw new Error('Unexpected URL: ' + u);
      }
    );

    try {
      await verifyUpstreamServiceVersions({
        frigateUrl: 'http://frigate:5000',
        go2rtcUrl: 'http://frigate:1984',
      });
      assert.deepEqual(requestedUrls.sort(), ['http://frigate:1984/api', 'http://frigate:5000/api/version']);
      assert.deepEqual(warnings, []);
    } finally {
      log.warn = origWarn;
    }
  });

  it('logs warnings without failing startup when Frigate or go2rtc API versions are below minimum', async () => {
    // Verify soft validation warns clearly when Frigate < 0.14.0 or go2rtc < 1.9.0 and continues cleanly.
    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));
    global.fetch = /** @type {typeof fetch} */ (
      async (url) => {
        const u = String(url);
        if (u === 'http://frigate:5000/api/version') {
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async text() {
                return '0.13.2-26ae608';
              },
            })
          );
        }
        if (u === 'http://frigate:1984/api') {
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async text() {
                return JSON.stringify({version: '1.8.5', rtsp: {listen: ':8554'}});
              },
            })
          );
        }
        throw new Error('Unexpected URL: ' + u);
      }
    );

    try {
      await verifyUpstreamServiceVersions({
        frigateUrl: 'http://frigate:5000',
        go2rtcUrl: 'http://frigate:1984',
      });
      assert.equal(warnings.length, 2);
      assert.equal(
        warnings.some((w) => w.includes('Frigate') && w.includes('0.13.2-26ae608') && w.includes('0.14.0')),
        true
      );
      assert.equal(
        warnings.some((w) => w.includes('go2rtc') && w.includes('1.8.5') && w.includes('1.9.0')),
        true
      );
    } finally {
      log.warn = origWarn;
    }
  });

  it('retries unverified upstream services after startup network errors and ignores dev stubs', async () => {
    // Verify slow-booting Frigate is retried without re-querying already-verified go2rtc, and warns once reachable.
    mock.timers.enable({apis: ['setTimeout']});
    /** @type {string[]} */
    const warnings = [];
    /** @type {string[]} */
    const calls = [];
    let frigateUp = false;
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));
    global.fetch = /** @type {typeof fetch} */ (
      async (url) => {
        const u = String(url);
        calls.push(u);
        if (u === 'http://frigate:5000/api/version') {
          if (!frigateUp) {
            throw new Error('connect ECONNREFUSED');
          }
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async text() {
                return JSON.stringify({version: '0.12.1'});
              },
            })
          );
        }
        if (u === 'http://frigate:1984/api') {
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async text() {
                return JSON.stringify({version: 'dev'});
              },
            })
          );
        }
        throw new Error('Unexpected URL: ' + u);
      }
    );

    try {
      await verifyUpstreamServiceVersions({
        frigateUrl: 'http://frigate:5000',
        go2rtcUrl: 'http://frigate:1984',
        retryDelayMs: 5000,
        maxRetries: 2,
      });
      assert.equal(warnings.length, 0);
      assert.equal(calls.filter((u) => u.endsWith('/api')).length, 1);
      assert.equal(calls.filter((u) => u.endsWith('/api/version')).length, 1);

      frigateUp = true;
      mock.timers.tick(5000);
      await flushAsync();

      assert.equal(calls.filter((u) => u.endsWith('/api')).length, 1);
      assert.equal(calls.filter((u) => u.endsWith('/api/version')).length, 2);
      assert.equal(warnings.length, 1);
      assert.equal(
        warnings[0].includes('Frigate') && warnings[0].includes('0.12.1') && warnings[0].includes('0.14.0'),
        true
      );
    } finally {
      log.warn = origWarn;
    }
  });

  it('validates eufy-security-ws serverVersion (>= 1.9.9) and maxSchemaVersion (>= 18) without duplicate spam', () => {
    // Verify eufy-security-ws soft validation accepts 1.9.9 / schema 18, warns on lower serverVersion or schema,
    // and deduplicates identical reconnect handshakes.
    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));

    try {
      assert.equal(validateEufyWsVersion({serverVersion: '1.9.9', maxSchemaVersion: 18}).ok, true);
      assert.equal(validateEufyWsVersion({serverVersion: '1.9.9', maxSchemaVersion: 20}).ok, true);
      assert.equal(validateEufyWsVersion({serverVersion: '3.1.0', maxSchemaVersion: 21}).ok, true);
      assert.equal(validateEufyWsVersion({maxSchemaVersion: 18}).ok, true);
      assert.equal(warnings.length, 0);

      const lowServer = validateEufyWsVersion({serverVersion: '1.9.8', maxSchemaVersion: 20});
      assert.equal(lowServer.ok, false);
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].includes('1.9.8') && warnings[0].includes('1.9.9'), true);

      // Duplicate reconnect with identical outdated version must not spam a second warning
      validateEufyWsVersion({serverVersion: '1.9.8', maxSchemaVersion: 20});
      assert.equal(warnings.length, 1);

      // Upgrading clears warning state; a different outdated schema/version warns once
      assert.equal(validateEufyWsVersion({serverVersion: '2.0.0', maxSchemaVersion: 20}).ok, true);
      const lowBoth = validateEufyWsVersion({serverVersion: '1.5.2', maxSchemaVersion: 17});
      assert.equal(lowBoth.ok, false);
      assert.equal(warnings.length, 2);
      assert.equal(
        warnings[1].includes('1.5.2') &&
          warnings[1].includes('17') &&
          warnings[1].includes('1.9.9') &&
          warnings[1].includes('18'),
        true
      );
    } finally {
      log.warn = origWarn;
    }
  });

  it('cancels scheduled startup retry timers when stopUpstreamVersionChecks() is called', async () => {
    // Verify stopUpstreamVersionChecks clears pending version retry timers so shutdown cancels future retries.
    // Full bootstrap()/shutdownBridge() wiring coverage belongs in bootstrap.test.js and shutdown.test.js (Step 9).
    mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1000});
    let calls = 0;
    global.fetch = /** @type {typeof fetch} */ (
      async () => {
        calls += 1;
        throw new Error('upstream down');
      }
    );

    await verifyUpstreamServiceVersions({
      frigateUrl: 'http://frigate:5000',
      go2rtcUrl: 'http://frigate:1984',
      retryDelayMs: 5000,
    });
    assert.equal(calls, 2);

    stopUpstreamVersionChecks();
    mock.timers.tick(6000);
    await flushAsync();
    assert.equal(calls, 2, 'stopUpstreamVersionChecks() must cancel any scheduled retry check');
  });

  it('never throws or emits false schema-0 warnings on malformed eufy-security-ws version frames', () => {
    // Verify malformed or non-numeric maxSchemaVersion/serverVersion fields never throw or coerce to schema 0.
    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));

    try {
      assert.equal(validateEufyWsVersion(null).ok, true);
      assert.equal(validateEufyWsVersion(undefined).ok, true);
      assert.equal(validateEufyWsVersion({}).ok, true);
      assert.equal(validateEufyWsVersion({serverVersion: '3.1.0', maxSchemaVersion: ''}).ok, true);
      assert.equal(validateEufyWsVersion({serverVersion: '3.1.0', maxSchemaVersion: '   '}).ok, true);
      assert.equal(validateEufyWsVersion({serverVersion: '3.1.0', maxSchemaVersion: false}).ok, true);
      assert.equal(validateEufyWsVersion({serverVersion: '3.1.0', maxSchemaVersion: []}).ok, true);
      assert.equal(validateEufyWsVersion({serverVersion: '3.1.0', maxSchemaVersion: Symbol('bad')}).ok, true);
      assert.equal(
        validateEufyWsVersion({serverVersion: Object.create(null), maxSchemaVersion: Object.create(null)}).ok,
        true
      );
      const throwingFrame = Object.defineProperty({}, 'maxSchemaVersion', {
        get() {
          throw new Error('corrupt getter');
        },
      });
      assert.equal(validateEufyWsVersion(throwingFrame).ok, true);
      assert.deepEqual(warnings, []);

      assert.equal(validateEufyWsVersion({serverVersion: '3.1.0', maxSchemaVersion: '18'}).ok, true);
      assert.deepEqual(warnings, []);

      const stringLowSchema = validateEufyWsVersion({serverVersion: '3.1.0', maxSchemaVersion: '17'});
      assert.equal(stringLowSchema.ok, false);
      assert.equal(stringLowSchema.schemaBelowMin, true);
      assert.equal(warnings.length, 1);
    } finally {
      log.warn = origWarn;
    }
  });

  it('aborts in-flight probes on shutdown, caps oversized bodies, and never rejects on broken responses', async () => {
    // Verify stopUpstreamVersionChecks aborts hanging startup probes, suppresses post-shutdown warnings,
    // caps streaming bodies, and swallows broken Response errors without unhandled rejections.
    /** @type {string[]} */
    const warnings = [];
    /** @type {string[]} */
    const errors = [];
    const origWarn = log.warn;
    const origError = log.error;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));
    log.error = (_scope, ...args) => errors.push(args.join(' '));

    try {
      let shuttingDown = false;
      /** @type {AbortSignal|null} */
      let frigateSignal = null;
      /** @type {((val: Response) => void)|null} */
      let resolveGo2rtc = null;

      global.fetch = /** @type {typeof fetch} */ (
        (url, opts) => {
          const u = String(url);
          if (u === 'http://frigate:5000/api/version') {
            frigateSignal = opts && opts.signal ? opts.signal : null;
            return new Promise((_resolve, reject) => {
              if (frigateSignal) {
                frigateSignal.addEventListener('abort', () => reject(new Error('This operation was aborted')), {
                  once: true,
                });
              }
            });
          }
          if (u === 'http://frigate:1984/api') {
            return new Promise((resolve) => {
              resolveGo2rtc = resolve;
            });
          }
          return Promise.reject(new Error('Unexpected URL: ' + u));
        }
      );

      const inFlightCheck = verifyUpstreamServiceVersions({
        frigateUrl: 'http://frigate:5000',
        go2rtcUrl: 'http://frigate:1984',
        isShuttingDown: () => shuttingDown,
      });

      const observedSignal = /** @type {AbortSignal|null} */ (frigateSignal);
      assert.ok(observedSignal, 'Expected AbortSignal to be passed to startup version fetch');
      assert.equal(observedSignal.aborted, false);

      shuttingDown = true;
      stopUpstreamVersionChecks();
      assert.equal(observedSignal.aborted, true, 'stopUpstreamVersionChecks() must abort in-flight startup fetch');
      const go2rtcResolver = /** @type {((val: Response) => void)|null} */ (resolveGo2rtc);
      if (go2rtcResolver) {
        go2rtcResolver(
          /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async text() {
                return JSON.stringify({version: '1.8.0'});
              },
            })
          )
        );
      }
      await inFlightCheck;
      assert.deepEqual(warnings, [], 'Post-shutdown responses must not emit startup version warnings');
      assert.deepEqual(errors, []);

      // Oversized/infinite streaming response body must be capped and cancelled promptly
      let generatedChunks = 0;
      let streamCancelled = false;
      const chunkPayload = new Uint8Array(32768).fill(0x61);
      global.fetch = /** @type {typeof fetch} */ (
        async () => {
          const body = new ReadableStream({
            pull(controller) {
              generatedChunks += 1;
              controller.enqueue(chunkPayload);
            },
            cancel() {
              streamCancelled = true;
            },
          });
          return /** @type {Response} */ (/** @type {unknown} */ ({ok: true, status: 200, body}));
        }
      );

      await verifyUpstreamServiceVersions({
        frigateUrl: 'http://frigate:5000',
        go2rtcUrl: '',
        maxRetries: 0,
      });
      assert.equal(streamCancelled, true, 'Oversized version stream must be cancelled instead of buffered to EOF');
      assert.equal(generatedChunks <= 4, true, 'Expected bounded chunk reads, got ' + generatedChunks);

      // Synchronous throws inside res.text() on 200 or 500 responses must never reject or log [ERROR]
      global.fetch = /** @type {typeof fetch} */ (
        async (url) => {
          if (String(url).endsWith('/api/version')) {
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                status: 200,
                text() {
                  throw new Error('sync 200 text throw');
                },
              })
            );
          }
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: false,
              status: 500,
              text() {
                throw new Error('sync 500 text throw');
              },
            })
          );
        }
      );

      await verifyUpstreamServiceVersions({
        frigateUrl: 'http://frigate:5000',
        go2rtcUrl: 'http://frigate:1984',
        maxRetries: 0,
      });
      assert.deepEqual(warnings, []);
      assert.deepEqual(errors, []);
    } finally {
      log.warn = origWarn;
      log.error = origError;
    }
  });

  it('delegates provider version checks to EufyPlatform.validateVersion when supported', async () => {
    // Verify: verifyUpstreamServiceVersions delegates provider versionInfo to eufyPlatform.validateVersion() only
    // when supportsVersionCheck is true, and safely skips when eufyPlatform is null or lacks the capability.
    /** @type {Array<Readonly<Record<string, unknown>>>} */
    const received = [];
    const supportingPlatform = {
      getCapabilities: () => ({supportsVersionCheck: true}),
      validateVersion: (/** @type {Readonly<Record<string, unknown>>} */ info) => {
        received.push(info);
        return {ok: true};
      },
    };
    const nonSupportingPlatform = {
      getCapabilities: () => ({supportsVersionCheck: false}),
      validateVersion: () => {
        throw new Error('must not be called when supportsVersionCheck is false');
      },
    };
    const versionInfo = Object.freeze({serverVersion: '1.9.9', maxSchemaVersion: 21});

    await verifyUpstreamServiceVersions({
      frigateUrl: '',
      go2rtcUrl: '',
      eufyPlatform: null,
      providerVersionInfo: versionInfo,
    });
    await verifyUpstreamServiceVersions({
      frigateUrl: '',
      go2rtcUrl: '',
      eufyPlatform: nonSupportingPlatform,
      providerVersionInfo: versionInfo,
    });
    await verifyUpstreamServiceVersions({
      frigateUrl: '',
      go2rtcUrl: '',
      eufyPlatform: supportingPlatform,
      providerVersionInfo: versionInfo,
    });

    assert.deepEqual(received, [versionInfo]);
  });

  it('soft-validates ha-eufy-sdk-bridge /healthz schemaVersion and optional semver with dedup and retry', async () => {
    // Verify D10: EUFY_SDK (0.8.0) and EUFY_SDK_SCHEMA (1) are probed on derived /healthz only when eufySdkUrl is
    // non-empty, warn once per distinct outdated schemaVersion or semver, retry transient 503/network errors,
    // and clear warning deduplication on resetServiceVersionChecks().
    assert.equal(MIN_SUPPORTED_VERSIONS.EUFY_SDK, '0.8.0');
    assert.equal(MIN_SUPPORTED_VERSIONS.EUFY_SDK_SCHEMA, 1);

    mock.timers.enable({apis: ['setTimeout']});
    /** @type {string[]} */
    const warnings = [];
    /** @type {string[]} */
    const calls = [];
    const origWarn = log.warn;
    log.warn = (_scope, ...args) => warnings.push(args.join(' '));

    /** @type {Array<{status?: number, body?: unknown, throwErr?: string}>} */
    const queue = [
      {status: 503, body: 'starting'},
      {status: 200, body: {ok: true, schemaVersion: 1, bridgeId: 'b1', auth: {state: 'ready'}}},
      {status: 200, body: {ok: true, schemaVersion: 0, bridgeId: 'b1', auth: {state: 'ready'}}},
      {status: 200, body: {ok: true, schemaVersion: 0, bridgeId: 'b1', auth: {state: 'ready'}}},
      {status: 200, body: {ok: true, schemaVersion: 1, version: '0.7.9'}},
      {status: 200, body: {ok: true, schemaVersion: 0, bridgeId: 'b1', auth: {state: 'ready'}}},
    ];
    global.fetch = /** @type {typeof fetch} */ (
      async (url) => {
        calls.push(String(url));
        const next = queue.shift() || {status: 200, body: {ok: true, schemaVersion: 1}};
        if (next.throwErr) {
          throw new Error(next.throwErr);
        }
        const status = next.status ?? 200;
        return /** @type {Response} */ (
          /** @type {unknown} */ ({
            ok: status >= 200 && status < 300,
            status,
            async text() {
              return typeof next.body === 'string' ? next.body : JSON.stringify(next.body);
            },
          })
        );
      }
    );

    try {
      // Blank and non-WS URLs skip probing entirely.
      await verifyUpstreamServiceVersions({frigateUrl: '', go2rtcUrl: '', eufySdkUrl: ''});
      await verifyUpstreamServiceVersions({frigateUrl: '', go2rtcUrl: '', eufySdkUrl: 'http://127.0.0.1:3000/ws'});
      assert.deepEqual(calls, []);

      // Transient 503 retries and settles silently on valid schemaVersion=1.
      await verifyUpstreamServiceVersions({
        frigateUrl: '',
        go2rtcUrl: '',
        eufySdkUrl: 'ws://127.0.0.1:3000/ws/',
        retryDelayMs: 2000,
        maxRetries: 2,
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0], 'http://127.0.0.1:3000/healthz');
      mock.timers.tick(2000);
      await flushAsync();
      assert.equal(calls.length, 2);
      assert.equal(warnings.length, 0);

      // Outdated schemaVersion=0 warns once and deduplicates repeated checks.
      await verifyUpstreamServiceVersions({frigateUrl: '', go2rtcUrl: '', eufySdkUrl: 'ws://127.0.0.1:3000/ws'});
      await verifyUpstreamServiceVersions({frigateUrl: '', go2rtcUrl: '', eufySdkUrl: 'ws://127.0.0.1:3000/ws'});
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].includes('ha-eufy-sdk-bridge') && warnings[0].includes('0'), true);

      // Optional semver lower than 0.8.0 warns once with version string.
      await verifyUpstreamServiceVersions({frigateUrl: '', go2rtcUrl: '', eufySdkUrl: 'wss://127.0.0.1:3443/ws'});
      assert.equal(calls[calls.length - 1], 'https://127.0.0.1:3443/healthz');
      assert.equal(warnings.length, 2);
      assert.equal(warnings[1].includes('0.7.9') && warnings[1].includes('0.8.0'), true);

      // resetServiceVersionChecks() clears SDK warning deduplication.
      resetServiceVersionChecks();
      await verifyUpstreamServiceVersions({frigateUrl: '', go2rtcUrl: '', eufySdkUrl: 'ws://127.0.0.1:3000/ws'});
      assert.equal(warnings.length, 3);
    } finally {
      log.warn = origWarn;
    }
  });
});
