// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Shared service-layer WebSocket and HTTP fetch stubs for Frigate, HTTP, Eufy, and orchestrator tests.
 */
'use strict';

require('./test-env');

const {EventEmitter} = require('node:events');
const {stations} = require('../../src/domain/station');
const {configureEufyClientHooks} = require('../../src/services/eufy-client');

/**
 * Minimal deterministic WebSocket fake for testing JSON-RPC and handshake frames across Eufy service modules.
 */
class FakeWebSocket extends EventEmitter {
  /**
   * @param {string} url - Target WebSocket URL.
   */
  constructor(url) {
    super();
    this.url = url;
    this.readyState = 1;
    /** @type {Array<Record<string, unknown>>} */
    this.sent = [];
    FakeWebSocket.lastInstance = this;
  }

  /**
   * @param {string} raw - Serialized JSON command frame.
   * @param {(err?: Error|null) => void} [cb] - Send completion callback.
   */
  send(raw, cb) {
    const parsed = JSON.parse(raw);
    this.sent.push(parsed);
    if (cb) {
      cb(null);
    }
    if (FakeWebSocket.onSend) {
      FakeWebSocket.onSend(this, parsed);
    }
  }

  close() {
    this.readyState = 3;
    this.emit('close');
  }
}
/** @type {FakeWebSocket|null} */
FakeWebSocket.lastInstance = null;
/** @type {((sock: FakeWebSocket, msg: Record<string, unknown>) => void)|null} */
FakeWebSocket.onSend = null;

/**
 * Closes any active FakeWebSocket and resets Eufy client hooks and station registries after a test.
 */
function resetFakeWebSocket() {
  if (FakeWebSocket.lastInstance && FakeWebSocket.lastInstance.readyState === 1) {
    configureEufyClientHooks({isShuttingDown: () => true});
    FakeWebSocket.lastInstance.close();
  }
  FakeWebSocket.lastInstance = null;
  FakeWebSocket.onSend = null;
  configureEufyClientHooks({cams: [], bySerial: new Map(), isShuttingDown: () => false});
  stations.resetRecovery();
  stations.resetOrchestration();
}

/**
 * Installs an in-memory default `global.fetch` stub returning HTTP 200 JSON responses so service
 * tests never open real network sockets.
 */
function installDefaultFetchStub() {
  global.fetch = /** @type {typeof fetch} */ (
    async () =>
      /** @type {Response} */ (
        /** @type {unknown} */ ({
          ok: true,
          status: 200,
          async json() {
            return {event_id: 'mock-ev', consumers: []};
          },
          async text() {
            return '';
          },
        })
      )
  );
}

module.exports = {
  FakeWebSocket,
  resetFakeWebSocket,
  installDefaultFetchStub,
};
