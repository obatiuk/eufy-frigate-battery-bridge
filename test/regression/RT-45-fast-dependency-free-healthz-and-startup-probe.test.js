/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-45: Fast Dependency-Free `/healthz` Liveness Response & Immediate Startup Binding
 * (docs/regression/RT-45-fast-dependency-free-healthz-and-startup-probe.md).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {REPO_ROOT, TEST_TMP_DIR} = require('../helpers/test-env');
const {installDefaultFetchStub} = require('../helpers/service-mocks');
const {createHttpRequestHandler} = require('../../src/api/http-server');

installDefaultFetchStub();

describe('RT-45: Fast Dependency-Free `/healthz` Liveness Response & Immediate Startup Binding', () => {
  it(
    'RT-45: exits 0 in Dockerfile HEALTHCHECK when BRIDGE_HTTP_PORT=0 has a live ready marker and ' +
      'exits 1 before marking ready on invalid startup configuration',
    () => {
      // Regression: Dockerfile HEALTHCHECK shell probe must require a live PID ready marker when BRIDGE_HTTP_PORT=0
      // and fail cleanly when startup configuration is invalid.
      const dockerfile = fs.readFileSync(path.resolve(__dirname, '..', '..', 'deploy', 'Dockerfile'), 'utf8');
      const healthDirectiveMatch = dockerfile.match(/HEALTHCHECK[^\n]*\\\r?\n\s*CMD\s+(.+)/);
      assert.ok(healthDirectiveMatch, 'deploy/Dockerfile must declare a HEALTHCHECK CMD');
      const [, healthCmd] = healthDirectiveMatch;
      const {execFileSync, spawnSync} = require('node:child_process');
      const healthTmpDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'health-port0-'));
      try {
        // Without a live ready marker (unstarted or failed config), BRIDGE_HTTP_PORT=0 must NOT report healthy
        assert.throws(() => {
          execFileSync('/bin/sh', ['-c', healthCmd.trim()], {
            env: {BRIDGE_HTTP_PORT: '0', TMPDIR: healthTmpDir},
            stdio: 'pipe',
          });
        });

        // Once a live bridge process writes its PID after passing config validation, BRIDGE_HTTP_PORT=0 exits 0
        const readyFile = path.join(healthTmpDir, 'eufy-bridge-ready.pid');
        fs.writeFileSync(readyFile, String(process.pid), 'utf8');
        execFileSync('/bin/sh', ['-c', healthCmd.trim()], {
          env: {BRIDGE_HTTP_PORT: '0', TMPDIR: healthTmpDir},
          stdio: 'pipe',
        });

        // Dead/exited PID in marker file must NOT report healthy
        fs.writeFileSync(readyFile, '99999999', 'utf8');
        assert.throws(() => {
          execFileSync('/bin/sh', ['-c', healthCmd.trim()], {
            env: {BRIDGE_HTTP_PORT: '0', TMPDIR: healthTmpDir},
            stdio: 'pipe',
          });
        });
      } finally {
        fs.rmSync(healthTmpDir, {recursive: true, force: true});
      }

      assert.throws(() => {
        execFileSync('/bin/sh', ['-c', healthCmd.trim()], {
          env: {BRIDGE_HTTP_PORT: '1'},
          stdio: 'pipe',
        });
      });

      // Regression: invalid configuration (YAML or env) must exit(1) cleanly before binding HTTP or marking
      // ready, so HEALTHCHECK never returns healthy (0) on invalid config under any BRIDGE_HTTP_PORT
      const invalidBootDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'invalid-cfg-health-'));
      try {
        const missingYamlPath = path.join(invalidBootDir, 'does-not-exist.yaml');
        const brokenSyntaxPath = path.join(invalidBootDir, 'broken-syntax.yaml');
        fs.writeFileSync(brokenSyntaxPath, 'cameras:\n  - serial: [unclosed\n', 'utf8');
        const badSchemaPath = path.join(invalidBootDir, 'bad-schema.yaml');
        fs.writeFileSync(badSchemaPath, 'unknown_option: true\ncameras: []\n', 'utf8');
        const dupCamPath = path.join(invalidBootDir, 'dup-cam.yaml');
        fs.writeFileSync(
          dupCamPath,
          'cameras:\n  - serial: SN0000000001\n    name: front\n  - serial: SN0000000002\n    name: front\n',
          'utf8'
        );
        const validYamlPath = path.join(invalidBootDir, 'valid.yaml');
        fs.writeFileSync(validYamlPath, 'cameras:\n  - serial: SN0000000001\n    mode: rtsp\n', 'utf8');

        const baseCleanEnv = Object.fromEntries(
          Object.entries(process.env).filter(
            ([k]) =>
              k !== 'NODE_TEST_CONTEXT' &&
              !k.startsWith('BRIDGE_') &&
              !k.startsWith('EUFY_WS_') &&
              !k.startsWith('EUFY_SDK_') &&
              !k.startsWith('FRIGATE_') &&
              !k.startsWith('GO2RTC_') &&
              k !== 'HA_WEBHOOK_URL'
          )
        );

        const invalidStartupCases = [
          {label: 'missing config.yaml in production', env: {NODE_ENV: 'production', BRIDGE_CONFIG: missingYamlPath}},
          {label: 'malformed YAML syntax', env: {NODE_ENV: 'production', BRIDGE_CONFIG: brokenSyntaxPath}},
          {label: 'unknown key and empty cameras', env: {NODE_ENV: 'production', BRIDGE_CONFIG: badSchemaPath}},
          {label: 'duplicate camera name', env: {NODE_ENV: 'production', BRIDGE_CONFIG: dupCamPath}},
          {
            label: 'invalid EUFY_WS_URL scheme on port 0',
            env: {
              NODE_ENV: 'production',
              BRIDGE_CONFIG: validYamlPath,
              BRIDGE_HTTP_PORT: '0',
              BRIDGE_EUFY_ADAPTER: 'eufy-ws',
              EUFY_WS_URL: 'http://wrong-scheme:3000',
            },
          },
          {
            label: 'invalid FRIGATE_URL syntax',
            env: {NODE_ENV: 'production', BRIDGE_CONFIG: validYamlPath, FRIGATE_URL: 'not-a-valid-url'},
          },
          {
            label: 'unknown BRIDGE_HWACCEL mode',
            env: {NODE_ENV: 'production', BRIDGE_CONFIG: validYamlPath, BRIDGE_HWACCEL: 'cuda_typo'},
          },
          {
            label: 'unknown BRIDGE_LOG_LEVEL',
            env: {NODE_ENV: 'production', BRIDGE_CONFIG: validYamlPath, BRIDGE_LOG_LEVEL: 'verbose_typo'},
          },
        ];

        for (const tc of invalidStartupCases) {
          const caseTmp = fs.mkdtempSync(path.join(invalidBootDir, 'case-'));
          // Pre-seed a stale PID marker to verify failed startup clears it so port=0 healthcheck still fails
          fs.writeFileSync(path.join(caseTmp, 'eufy-bridge-ready.pid'), String(process.pid), 'utf8');
          const runEnv = {
            ...baseCleanEnv,
            TMPDIR: caseTmp,
            BRIDGE_CACHE_DIR: path.join(caseTmp, 'cache'),
            BRIDGE_HTTP_PORT: tc.env.BRIDGE_HTTP_PORT || '1',
            ...tc.env,
          };
          const appRun = spawnSync(process.execPath, [path.join(REPO_ROOT, 'src/app.js')], {
            env: runEnv,
            encoding: 'utf8',
            timeout: 5000,
          });
          assert.equal(appRun.status, 1, 'Expected exit code 1 for invalid config case: ' + tc.label);
          const combinedLogs = (appRun.stdout || '') + (appRun.stderr || '');
          assert.match(
            combinedLogs,
            /\[ERROR\] - \[bridge\] startup configuration error:/,
            'Expected structured startup error log for: ' + tc.label
          );
          assert.equal(
            combinedLogs.includes('\n    at '),
            false,
            'Startup configuration error must not print a stack trace for: ' + tc.label
          );

          const probeRun = spawnSync('/bin/sh', ['-c', healthCmd.trim()], {
            env: runEnv,
            encoding: 'utf8',
            timeout: 5000,
          });
          assert.notEqual(
            probeRun.status,
            0,
            'HEALTHCHECK must NEVER return 0 (healthy) when configuration is invalid: ' + tc.label
          );
        }
      } finally {
        fs.rmSync(invalidBootDir, {recursive: true, force: true});
      }
    }
  );

  it(
    'RT-45: serves dependency-free fixed-length /healthz responses immediately on startup without ' +
      'exposing ws_connected or waiting for camera initialization',
    async () => {
      // Regression: /healthz must reply immediately with fixed-length {"ok":true} (Connection: close)
      // even before cameras finish initializing and must omit ws_connected regardless of WS state
      const {PassThrough} = require('node:stream');
      /** @type {import('../../src/domain/camera').Camera[]} */
      const bootstrapCams = [];
      let shuttingDown = false;
      const handler = createHttpRequestHandler(bootstrapCams, {
        wakeCameraExternal: () => ({}),
        isShuttingDown: () => shuttingDown,
      });

      const sendProbe = async (/** @type {string} */ method, /** @type {string} */ url) => {
        const req = Object.assign(new PassThrough(), {method, url});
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
            end(chunk = '') {
              body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
              resolve(undefined);
            },
          };
          void handler(
            /** @type {import('node:http').IncomingMessage} */ (/** @type {unknown} */ (req)),
            /** @type {import('node:http').ServerResponse} */ (/** @type {unknown} */ (res))
          );
        });
        req.end();
        await done;
        return {status, headers, body};
      };

      const earlyProbe = await sendProbe('GET', '/healthz');
      assert.equal(earlyProbe.status, 200);
      assert.equal(earlyProbe.body, '{"ok":true}');
      assert.equal(earlyProbe.headers['content-type'], 'application/json');
      assert.equal(earlyProbe.headers['content-length'], '11');
      assert.equal(earlyProbe.headers['cache-control'], 'no-store');
      assert.equal(earlyProbe.headers.connection, 'close');

      const absUriProbe = await sendProbe('GET', 'http://127.0.0.1:8080/healthz');
      assert.equal(absUriProbe.status, 200);
      assert.equal(absUriProbe.body, '{"ok":true}');

      shuttingDown = true;
      const shutdownProbe = await sendProbe('GET', '/healthz');
      assert.equal(shutdownProbe.status, 503);
      assert.equal(shutdownProbe.body, '{"ok":false}');
      assert.equal(shutdownProbe.headers['content-length'], '12');
      assert.equal(shutdownProbe.headers.connection, 'close');

      const shutdownHeadProbe = await sendProbe('HEAD', '/health');
      assert.equal(shutdownHeadProbe.status, 503);
      assert.equal(shutdownHeadProbe.body, '');
      assert.equal(shutdownHeadProbe.headers['content-length'], '12');

      const bootstrapSource = fs.readFileSync(
        path.resolve(__dirname, '..', '..', 'src', 'app', 'bootstrap.js'),
        'utf8'
      );
      const bootstrapBodyMatch = bootstrapSource.match(/function bootstrap\(\)\s*\{([\s\S]*?)\n\}/);
      assert.ok(bootstrapBodyMatch, 'src/app/bootstrap.js must define bootstrap()');
      const bootstrapBody = bootstrapBodyMatch[1];
      const httpStartIdx = bootstrapBody.indexOf('startHttpServer(');
      const camInitIdx = bootstrapBody.search(/initCameras\(|createCameras\(/);
      assert.ok(
        httpStartIdx !== -1 && camInitIdx !== -1 && httpStartIdx < camInitIdx,
        'bootstrap() must bind startHttpServer() before synchronous camera snapshot decoding'
      );
    }
  );
});
