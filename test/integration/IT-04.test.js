// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Integration test IT-04: real child-process startup, Dockerfile HEALTHCHECK, and SIGTERM probe abort
 * (src/app.js, src/infra/service-versions.js).
 */
'use strict';

const {execFileSync, spawn} = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const {WebSocketServer} = require('ws');

const {REPO_ROOT, TEST_TMP_DIR} = require('../helpers/test-env');

const LOOPBACK_TIMEOUT_MS = 5000;
const CONDITION_TIMEOUT_MS = 10_000;

/**
 * Awaits a promise with a bounded timeout so stalled child shutdowns fail fast instead of hanging.
 *
 * @template T
 * @param {Promise<T>} promise - Promise to settle.
 * @param {string} description - Failure context label.
 * @param {number} [timeoutMs=CONDITION_TIMEOUT_MS] - Maximum wait in milliseconds.
 * @returns {Promise<T>}
 */
function withTimeout(promise, description, timeoutMs = CONDITION_TIMEOUT_MS) {
  /** @type {ReturnType<typeof setTimeout>|null} */
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Timed out after ' + String(timeoutMs) + 'ms waiting for ' + description));
    }, timeoutMs);
    timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
    }
  });
}

/**
 * Issues a real loopback HTTP request against 127.0.0.1:<port> and returns status, headers, and body.
 *
 * @param {number} port - Bound loopback TCP port.
 * @param {string} method - HTTP method.
 * @param {string} reqPath - Request target path and query.
 * @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, body: string }>}
 */
function sendLoopbackRequest(port, method, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        timeout: LOOPBACK_TIMEOUT_MS,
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
      req.destroy(new Error('Loopback request timed out: ' + method + ' ' + reqPath));
    });
    req.once('error', reject);
    req.end();
  });
}

describe('Container Startup & Dockerfile HEALTHCHECK Integration (src/app.js)', () => {
  it('IT-04: Child Process Startup, Dockerfile HEALTHCHECK & SIGTERM Probe Abort (src/app.js)', async () => {
    // Verify: real src/app.js startup serves 200 /healthz and passes Dockerfile HEALTHCHECK immediately while
    // upstream version endpoints hang, refuse connections, or report outdated versions, and aborts probes on SIGTERM.
    const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'deploy/Dockerfile'), 'utf8');
    const healthMatch = dockerfile.match(/HEALTHCHECK[^\n]*\\\r?\n\s*CMD\s+(.+)/);
    assert.ok(healthMatch, 'deploy/Dockerfile must declare HEALTHCHECK CMD');
    const healthCmd = healthMatch[1].trim();

    const reservePort = () =>
      new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
          const addr = /** @type {net.AddressInfo} */ (srv.address());
          srv.close((err) => (err ? reject(err) : resolve(addr.port)));
        });
      });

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

    const bootDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'version-boot-'));
    const binDir = path.join(bootDir, 'bin');
    fs.mkdirSync(binDir, {recursive: true});
    const fakeFfmpegPath = path.join(binDir, 'ffmpeg');
    fs.writeFileSync(fakeFfmpegPath, '#!/bin/sh\ncat >/dev/null\n', {mode: 0o755});
    const configPath = path.join(bootDir, 'config.yaml');
    fs.writeFileSync(configPath, 'cameras:\n  - serial: SN0000000001\n    mode: rtsp\n', 'utf8');

    let frigateRequestArrived = false;
    let frigateRequestAborted = false;
    let abortedAt = 0;
    let notifyMockState = () => {};

    const upstreamServer = http.createServer((req, res) => {
      if (req.url === '/api/version') {
        frigateRequestArrived = true;
        notifyMockState();
        req.once('close', () => {
          if (!res.writableEnded) {
            abortedAt = Date.now();
            frigateRequestAborted = true;
            notifyMockState();
          }
        });
        return;
      }
      if (req.url === '/api') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({version: '1.8.5', rtsp: {listen: ':8554'}}));
        return;
      }
      if (req.url === '/api/streams') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end('{}');
        return;
      }
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end('{"cameras":{}}');
    });

    const wss = new WebSocketServer({server: upstreamServer});
    wss.on('connection', (sock) => {
      sock.send(
        JSON.stringify({
          type: 'version',
          driverVersion: '2.4.0',
          serverVersion: '1.9.8',
          minSchemaVersion: 0,
          maxSchemaVersion: 17,
        })
      );
      sock.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.command === 'set_api_schema') {
          sock.send(JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
        } else if (msg.command === 'start_listening') {
          sock.send(
            JSON.stringify({
              type: 'result',
              messageId: msg.messageId,
              success: true,
              result: {state: {driver: {connected: true}, stations: [], devices: []}},
            })
          );
        } else {
          sock.send(JSON.stringify({type: 'result', messageId: msg.messageId, success: true, result: {}}));
        }
      });
    });

    await /** @type {Promise<void>} */ (
      new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()))
    );
    const upstreamPort = /** @type {net.AddressInfo} */ (upstreamServer.address()).port;
    const bridgePort = await reservePort();

    /** @type {import('node:child_process').ChildProcess|null} */
    let child = null;
    /** @type {import('node:child_process').ChildProcess|null} */
    let portZeroChild = null;

    try {
      const state = {logs: '', waiters: /** @type {Array<() => void>} */ ([])};
      const wakeWaiters = () => {
        const current = state.waiters.splice(0, state.waiters.length);
        for (const fn of current) {
          fn();
        }
      };
      notifyMockState = wakeWaiters;

      const waitForCondition = (
        /** @type {() => boolean} */ predicate,
        /** @type {string} */ description,
        timeoutMs = CONDITION_TIMEOUT_MS
      ) =>
        /** @type {Promise<void>} */ (
          new Promise((resolve, reject) => {
            let settled = false;
            /** @type {ReturnType<typeof setTimeout>|null} */
            let timer = null;
            const cleanup = () => {
              settled = true;
              if (timer !== null) {
                clearTimeout(timer);
                timer = null;
              }
              const idx = state.waiters.indexOf(check);
              if (idx !== -1) {
                state.waiters.splice(idx, 1);
              }
            };
            const check = () => {
              if (settled) {
                return;
              }
              if (predicate()) {
                cleanup();
                resolve();
                return;
              }
              if (child && child.exitCode !== null) {
                cleanup();
                reject(
                  new Error('Bridge exited early (' + child.exitCode + ') before ' + description + '\n' + state.logs)
                );
                return;
              }
              if (!state.waiters.includes(check)) {
                state.waiters.push(check);
              }
            };
            timer = setTimeout(() => {
              if (settled) {
                return;
              }
              cleanup();
              reject(
                new Error('Timed out after ' + String(timeoutMs) + 'ms waiting for ' + description + '\n' + state.logs)
              );
            }, timeoutMs);
            timer.unref();
            check();
          })
        );

      const caseTmp = path.join(bootDir, 'tmp-http');
      fs.mkdirSync(caseTmp, {recursive: true});
      const childEnv = {
        ...baseCleanEnv,
        PATH: binDir + path.delimiter + (baseCleanEnv.PATH || '/usr/bin:/bin'),
        NODE_ENV: 'production',
        TMPDIR: caseTmp,
        BRIDGE_CACHE_DIR: path.join(caseTmp, 'cache'),
        BRIDGE_CONFIG: configPath,
        BRIDGE_HTTP_PORT: String(bridgePort),
        BRIDGE_LOG_LEVEL: 'info',
        FRIGATE_URL: 'http://127.0.0.1:' + upstreamPort,
        GO2RTC_URL: 'http://127.0.0.1:' + upstreamPort,
        BRIDGE_EUFY_ADAPTER: 'eufy-ws',
        EUFY_WS_URL: 'ws://127.0.0.1:' + upstreamPort,
      };

      const spawnedBridge = spawn(process.execPath, [path.join(REPO_ROOT, 'src/app.js')], {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child = spawnedBridge;
      assert.ok(spawnedBridge.stdout && spawnedBridge.stderr);
      spawnedBridge.stdout.on('data', (chunk) => {
        state.logs += chunk.toString('utf8');
        wakeWaiters();
      });
      spawnedBridge.stderr.on('data', (chunk) => {
        state.logs += chunk.toString('utf8');
        wakeWaiters();
      });
      spawnedBridge.once('exit', wakeWaiters);

      await waitForCondition(
        () =>
          state.logs.includes('HTTP server listening on 0.0.0.0:' + bridgePort) &&
          frigateRequestArrived &&
          state.logs.includes('go2rtc API version 1.8.5 is lower than minimum supported version 1.9.0') &&
          state.logs.includes('eufy-security-ws version 1.9.8 (maxSchemaVersion=17)') &&
          state.logs.includes('listening for eufy events (apiSchema=17)'),
        'HTTP server + hanging Frigate probe + go2rtc/eufy-ws soft warnings'
      );

      execFileSync('/bin/sh', ['-c', healthCmd], {env: childEnv, stdio: 'pipe', timeout: LOOPBACK_TIMEOUT_MS});
      const healthProbe = await sendLoopbackRequest(bridgePort, 'GET', '/healthz');
      assert.equal(healthProbe.status, 200);
      assert.equal(healthProbe.body, '{"ok":true}');
      assert.equal(spawnedBridge.exitCode, null);
      assert.equal(state.logs.includes('[ERROR]'), false, 'Unexpected [ERROR] during startup:\n' + state.logs);

      const exitPromise = new Promise((resolve) => spawnedBridge.once('exit', (code) => resolve(code)));
      const sigtermAt = Date.now();
      spawnedBridge.kill('SIGTERM');
      await waitForCondition(() => frigateRequestAborted, 'hanging Frigate version probe abort on SIGTERM');
      assert.equal(
        abortedAt - sigtermAt < 1500,
        true,
        'Hanging probe must abort immediately before 1500ms process.exit (delta=' +
          String(abortedAt - sigtermAt) +
          'ms)'
      );
      const exitCode = await withTimeout(exitPromise, 'bridge SIGTERM exit');
      assert.equal(exitCode, 0);
      assert.equal(fs.existsSync(path.join(caseTmp, 'eufy-bridge-ready.pid')), false);
      assert.equal(state.logs.includes('[ERROR]'), false, 'Unexpected [ERROR] on shutdown:\n' + state.logs);

      const portZeroTmp = path.join(bootDir, 'tmp-port0');
      fs.mkdirSync(portZeroTmp, {recursive: true});
      const closedPort = await reservePort();
      const portZeroEnv = {
        ...baseCleanEnv,
        PATH: binDir + path.delimiter + (baseCleanEnv.PATH || '/usr/bin:/bin'),
        NODE_ENV: 'production',
        TMPDIR: portZeroTmp,
        BRIDGE_CACHE_DIR: path.join(portZeroTmp, 'cache'),
        BRIDGE_CONFIG: configPath,
        BRIDGE_HTTP_PORT: '0',
        BRIDGE_LOG_LEVEL: 'info',
        FRIGATE_URL: 'http://127.0.0.1:' + closedPort,
        GO2RTC_URL: 'http://127.0.0.1:' + closedPort,
        BRIDGE_EUFY_ADAPTER: 'eufy-ws',
        EUFY_WS_URL: 'ws://127.0.0.1:' + closedPort,
      };

      let portZeroLogs = '';
      const spawnedPortZero = spawn(process.execPath, [path.join(REPO_ROOT, 'src/app.js')], {
        env: portZeroEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      portZeroChild = spawnedPortZero;
      assert.ok(spawnedPortZero.stdout && spawnedPortZero.stderr);
      const portZeroExitPromise = new Promise((resolve) => spawnedPortZero.once('exit', (code) => resolve(code)));
      await withTimeout(
        new Promise((resolve, reject) => {
          const onChunk = (/** @type {Buffer} */ chunk) => {
            portZeroLogs += chunk.toString('utf8');
            if (portZeroLogs.includes('eufy-frigate-battery-bridge starting:')) {
              resolve(undefined);
            }
          };
          spawnedPortZero.stdout.on('data', onChunk);
          spawnedPortZero.stderr.on('data', onChunk);
          spawnedPortZero.once('exit', (code) =>
            reject(new Error('BRIDGE_HTTP_PORT=0 exited early (' + code + '):\n' + portZeroLogs))
          );
        }),
        'BRIDGE_HTTP_PORT=0 startup'
      );

      execFileSync('/bin/sh', ['-c', healthCmd], {env: portZeroEnv, stdio: 'pipe', timeout: LOOPBACK_TIMEOUT_MS});
      assert.equal(portZeroLogs.includes('unhandled promise rejection'), false);
      assert.equal(portZeroLogs.includes('uncaught exception'), false);

      spawnedPortZero.kill('SIGTERM');
      const portZeroExitCode = await withTimeout(portZeroExitPromise, 'BRIDGE_HTTP_PORT=0 SIGTERM exit');
      assert.equal(portZeroExitCode, 0);
    } finally {
      /** @type {Array<Promise<unknown>>} */
      const pendingKills = [];
      for (const proc of [child, portZeroChild]) {
        if (proc && proc.exitCode === null && proc.signalCode === null) {
          pendingKills.push(new Promise((resolve) => proc.once('exit', () => resolve(undefined))));
          proc.kill('SIGKILL');
        }
      }
      if (pendingKills.length > 0) {
        await withTimeout(Promise.all(pendingKills), 'fallback SIGKILL exit', 2000).catch(() => {});
      }
      wss.close();
      upstreamServer.closeAllConnections();
      await /** @type {Promise<void>} */ (new Promise((resolve) => upstreamServer.close(() => resolve())));
      fs.rmSync(bootDir, {recursive: true, force: true});
    }
  });
});
