// Regression: OnnxMaskLocator killed the forked worker when child.send() returned false on 1.38 MB IPC backpressure.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-72 (docs/regression/RT-72-onnx-worker-ipc-backpressure.md).
 */
'use strict';

const childProcess = require('node:child_process');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {W, H, FRAME, resolveCameraConfig} = require('../../src/infra/config');
const {log} = require('../../src/infra/logger');
const {OnnxMaskLocator} = require('../../src/detection/locators/onnx-locator');

const FULL_FRAME_BYTES = 1382400;
const STDERR_BURST_BYTES = 131072;

const REAL_WORKER_SOURCE = [
  "'use strict';",
  'const EXPECTED_BYTES = ' + String(FULL_FRAME_BYTES) + ';',
  'const STDERR_CHUNK = Buffer.alloc(' + String(STDERR_BURST_BYTES) + ", 'x');",
  "process.on('message', (rawMsg) => {",
  "  if (!rawMsg || typeof rawMsg !== 'object') return;",
  "  if (rawMsg.type === 'init') {",
  "    process.stderr.write('rt72 worker init stderr\\n', () => {",
  "      if (typeof process.send === 'function' && process.connected) {",
  "        process.send({type: 'ready', id: rawMsg.id, loadMs: 2, modelPath: rawMsg.modelPath});",
  '      }',
  '    });',
  '    return;',
  '  }',
  "  if (rawMsg.type === 'infer') {",
  '    const frame = rawMsg.frame;',
  '    const validLen = frame && frame.byteLength === EXPECTED_BYTES;',
  '    const validHead = validLen && frame[0] === 42;',
  '    const validMid = validLen && frame[691200] === 128;',
  '    const validTail = validLen && frame[EXPECTED_BYTES - 1] === 199;',
  '    if (!validHead || !validMid || !validTail) {',
  "      if (typeof process.send === 'function' && process.connected) {",
  "        process.send({type: 'error', id: rawMsg.id, error: 'corrupted frame payload'});",
  '      }',
  '      return;',
  '    }',
  '    process.stderr.write(STDERR_CHUNK, () => {',
  "      if (typeof process.send === 'function' && process.connected) {",
  '        process.send({',
  "          type: 'result',",
  '          id: rawMsg.id,',
  '          durationMs: 3,',
  "          detections: [{target: 'tv', score: 0.91, box: [0.5, 0.2, 0.3, 0.35]}],",
  '        });',
  '      }',
  '    });',
  '    return;',
  '  }',
  "  if (rawMsg.type === 'shutdown') {",
  "    if (typeof process.send === 'function' && process.connected) {",
  "      process.send({type: 'shutdown_ack', id: rawMsg.id});",
  '    }',
  '    process.exit(0);',
  '  }',
  '});',
].join('\n');

/**
 * Builds a deterministic 1280x720 YUV420p frame buffer with sentinel bytes verified by the child worker.
 *
 * @returns {Buffer}
 */
function createFullYuvFrame() {
  const buf = Buffer.alloc(FULL_FRAME_BYTES, 128);
  buf[0] = 42;
  buf[691200] = 128;
  buf[FULL_FRAME_BYTES - 1] = 199;
  return buf;
}

/**
 * Fake forked child process for testing IPC disconnect, callback error, synchronous throw, and backpressure.
 */
class ScriptedWorkerChild extends EventEmitter {
  /**
   * @param {{
   *   connectedOnSpawn?: boolean,
   *   onSend?: (
   *     msg: Record<string, unknown>,
   *     cb: ((err: Error | null) => void) | undefined,
   *     child: ScriptedWorkerChild
   *   ) => boolean,
   * }} [opts={}]
   */
  constructor(opts = {}) {
    super();
    /** @type {boolean} */
    this.connected = opts.connectedOnSpawn !== false;
    /** @type {string[]} */
    this.killedSignals = [];
    /** @type {Array<Record<string, unknown>>} */
    this.sentMessages = [];
    /** @type {EventEmitter|null} */
    this.stderr = null;
    this._onSend = opts.onSend;
  }

  /**
   * @param {Record<string, unknown>} msg
   * @param {(err: Error | null) => void} [cb]
   * @returns {boolean}
   */
  send(msg, cb) {
    this.sentMessages.push(msg);
    if (this._onSend) {
      return this._onSend(msg, cb, this);
    }
    if (typeof cb === 'function') {
      queueMicrotask(() => cb(null));
    }
    return true;
  }

  /**
   * @param {string} [signal='SIGTERM']
   * @returns {boolean}
   */
  kill(signal = 'SIGTERM') {
    this.killedSignals.push(signal);
    if (this.connected) {
      this.connected = false;
      queueMicrotask(() => this.emit('exit', null, signal));
    }
    return true;
  }
}

describe('Regression RT-72: ONNX Worker IPC Backpressure & Stderr Drain', () => {
  it('RT-72: delivers full 1280x720 YUV420p frames across real IPC backpressure without killing worker', async (t) => {
    assert.equal(W, 1280);
    assert.equal(H, 720);
    assert.equal(FRAME, FULL_FRAME_BYTES);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt72-onnx-ipc-'));
    const workerPath = path.join(tmpDir, 'mock-onnx-worker.js');
    fs.writeFileSync(workerPath, REAL_WORKER_SOURCE, 'utf8');

    /** @type {Array<{type: string, returned: boolean, connected: boolean}>} */
    const sendRecords = [];
    /** @type {string[]} */
    const preShutdownKills = [];
    /** @type {string[]} */
    const warnings = [];
    let forkCount = 0;

    const origWarn = log.warn;
    log.warn = (scope, ...args) => {
      warnings.push(String(scope) + ': ' + args.map(String).join(' '));
    };

    const locator = new OnnxMaskLocator({
      workerPath,
      idleUnloadMs: 0,
      initTimeoutMs: 5000,
      inferTimeoutMs: 5000,
      forkFn: (modulePath, args, opts) => {
        forkCount += 1;
        const child = childProcess.fork(modulePath, [...args], opts);
        const origSend = child.send.bind(child);
        const origKill = child.kill.bind(child);
        // Wrap send/kill to observe real Node IPC backpressure return values without mocking the transport.
        child.send = /** @type {typeof child.send} */ (
          function wrappedSend(msg, ...rest) {
            const ret = /** @type {(...sendArgs: unknown[]) => boolean} */ (origSend)(msg, ...rest);
            const payload = /** @type {Record<string, unknown>} */ (msg);
            sendRecords.push({
              type: typeof payload.type === 'string' ? payload.type : '',
              returned: ret,
              connected: child.connected,
            });
            return ret;
          }
        );
        child.kill = /** @type {typeof child.kill} */ (
          function wrappedKill(signal) {
            preShutdownKills.push(String(signal || 'SIGTERM'));
            return origKill(signal);
          }
        );
        return child;
      },
    });

    t.after(async () => {
      log.warn = origWarn;
      await locator.shutdown();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    });

    const camCfg = resolveCameraConfig({
      name: 'rt72_cam',
      rtsp_url: 'rtsp://192.0.2.72:554/live0',
      privacy_masks: [{id: 'living_tv', target: 'tv'}],
    });

    const frameBuffer = createFullYuvFrame();
    const res1 = await locator.locate({
      cameraName: 'rt72_cam',
      frame: frameBuffer,
      width: W,
      height: H,
      masks: camCfg.privacyMasks,
      lockedBoxes: new Map(),
      now: 1000,
    });

    const frameUint8 = new Uint8Array(frameBuffer.buffer, frameBuffer.byteOffset, frameBuffer.byteLength);
    const res2 = await locator.locate({
      cameraName: 'rt72_cam',
      frame: frameUint8,
      width: W,
      height: H,
      masks: camCfg.privacyMasks,
      lockedBoxes: new Map(),
      now: 2000,
    });

    assert.equal(res1.ok, true, 'RT-72: First 1280x720 Buffer frame must succeed under IPC backpressure');
    assert.equal(res1.detections.length, 1);
    assert.equal(res1.detections[0].target, 'tv');
    assert.equal(res2.ok, true, 'RT-72: Second 1280x720 Uint8Array frame must reuse the live worker');
    assert.equal(res2.detections.length, 1);
    assert.equal(forkCount, 1, 'RT-72: Worker must not be killed and respawned on backpressure');
    assert.equal(locator.isWorkerRunning(), true);
    assert.equal(preShutdownKills.length, 0, 'RT-72: Backpressure must not send SIGTERM to worker');
    assert.equal(
      sendRecords.some((rec) => rec.type === 'infer' && rec.returned === false && rec.connected === true),
      true,
      'RT-72: Real 1.38 MB frame send must exercise Node IPC backpressure (returned === false while connected)'
    );
    assert.equal(
      warnings.some((line) => line.includes('IPC channel closed')),
      false,
      'RT-72: Must not log false IPC channel closed warnings on backpressure'
    );
  });

  it('RT-72: triggers failure on disconnected child, send callback error, and synchronous send throw', async (t) => {
    const camCfg = resolveCameraConfig({
      name: 'rt72_fail_cam',
      rtsp_url: 'rtsp://192.0.2.73:554/live0',
      privacy_masks: [{id: 'living_tv', target: 'tv'}],
    });
    const frame = createFullYuvFrame();
    const req = {
      cameraName: 'rt72_fail_cam',
      frame,
      width: W,
      height: H,
      masks: camCfg.privacyMasks,
      lockedBoxes: new Map(),
      now: 1000,
    };

    /** @type {string[]} */
    const warnings = [];
    const origWarn = log.warn;
    log.warn = (scope, ...args) => {
      warnings.push(String(scope) + ': ' + args.map(String).join(' '));
    };
    t.after(() => {
      log.warn = origWarn;
    });

    /** @type {ScriptedWorkerChild[]} */
    const spawned = [];
    let scenario = 0;

    const locator = new OnnxMaskLocator({
      idleUnloadMs: 0,
      initTimeoutMs: 500,
      inferTimeoutMs: 500,
      forkFn: () => {
        scenario += 1;
        const current = scenario;
        let child;
        if (current === 1) {
          // Scenario 1: genuinely disconnected before init send
          child = new ScriptedWorkerChild({connectedOnSpawn: false});
        } else if (current === 2) {
          // Scenario 2: genuinely disconnected after ready, before infer send
          child = new ScriptedWorkerChild({
            onSend: (msg, cb, c) => {
              if (msg.type === 'init') {
                if (typeof cb === 'function') {
                  queueMicrotask(() => cb(null));
                }
                queueMicrotask(() => {
                  c.emit('message', {type: 'ready', id: msg.id, loadMs: 1, modelPath: msg.modelPath});
                  c.connected = false;
                });
              }
              return true;
            },
          });
        } else if (current === 3) {
          // Scenario 3: async child.send() callback error on infer
          child = new ScriptedWorkerChild({
            onSend: (msg, cb, c) => {
              if (msg.type === 'init') {
                if (typeof cb === 'function') {
                  queueMicrotask(() => cb(null));
                }
                queueMicrotask(() => {
                  c.emit('message', {type: 'ready', id: msg.id, loadMs: 1, modelPath: msg.modelPath});
                });
                return true;
              }
              if (msg.type === 'infer' && typeof cb === 'function') {
                queueMicrotask(() => cb(new Error('ERR_IPC_CHANNEL_CLOSED')));
              }
              return false;
            },
          });
        } else {
          // Scenario 4: synchronous child.send() throw on init
          child = new ScriptedWorkerChild({
            onSend: () => {
              throw new Error('Channel closed synchronously');
            },
          });
        }
        spawned.push(child);
        return /** @type {never} */ (child);
      },
    });
    t.after(async () => {
      await locator.shutdown();
    });

    const rDisconnectedInit = await locator.locate(req);
    assert.equal(rDisconnectedInit.ok, false);
    assert.equal(locator.isWorkerRunning(), false);
    assert.deepEqual(spawned[0].killedSignals, ['SIGTERM']);
    assert.equal(spawned[0].sentMessages.length, 0, 'RT-72: Must not invoke send() when connected === false');

    const rDisconnectedInfer = await locator.locate(req);
    assert.equal(rDisconnectedInfer.ok, false);
    assert.equal(locator.isWorkerRunning(), false);
    assert.deepEqual(spawned[1].killedSignals, ['SIGTERM']);
    assert.equal(
      spawned[1].sentMessages.some((m) => m.type === 'infer'),
      false,
      'RT-72: Must not invoke infer send() when connected === false'
    );

    const rCallbackErr = await locator.locate(req);
    assert.equal(rCallbackErr.ok, false);
    assert.ok(rCallbackErr.error && rCallbackErr.error.includes('ERR_IPC_CHANNEL_CLOSED'));
    assert.equal(locator.isWorkerRunning(), false);
    assert.deepEqual(spawned[2].killedSignals, ['SIGTERM']);

    const rSyncThrow = await locator.locate(req);
    assert.equal(rSyncThrow.ok, false);
    assert.ok(rSyncThrow.error && rSyncThrow.error.includes('Channel closed synchronously'));
    assert.equal(locator.isWorkerRunning(), false);
    assert.deepEqual(spawned[3].killedSignals, ['SIGTERM']);
  });
});
