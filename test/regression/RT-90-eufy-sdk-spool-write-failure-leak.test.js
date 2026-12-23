// Regression: RT-90 - Eufy SDK spool write failure (maxBytes exceeded) must settle done,
// report onError once, fire onSettled once, and remove temp spool dirs without external cancel().
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-90: Eufy SDK spool write failure leak in startDemuxedSdkRecordingDownload.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

require('../helpers/test-env');
const {startDemuxedSdkRecordingDownload} = require('../../src/adapters/eufy/eufy-sdk/sdk-mp4-demux');

/**
 * Awaits `promise` with a bounded timeout so a stuck `done` promise fails Red cleanly instead of hanging.
 *
 * @param {Promise<unknown>} promise - Promise under test.
 * @param {number} timeoutMs - Maximum wait in milliseconds.
 * @returns {Promise<'settled'|'timed_out'>}
 */
function raceTimeout(promise, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timed_out'), timeoutMs);
    timer.unref();
    void promise.then(
      () => {
        clearTimeout(timer);
        resolve('settled');
      },
      () => {
        clearTimeout(timer);
        resolve('settled');
      }
    );
  });
}

describe('Regression RT-90: Eufy SDK spool write failure cleanup', () => {
  it('RT-90: settles done, fires onError/onSettled once, and removes spool dir on maxBytes overflow', async (t) => {
    const isolatedTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rt90-tmp-'));
    t.mock.method(os, 'tmpdir', () => isolatedTmp);
    try {
      let streamCancelled = false;
      /** @type {unknown[]} */
      const errors = [];
      let started = 0;
      let finished = 0;
      let settled = 0;

      const res = await startDemuxedSdkRecordingDownload({
        httpBaseUrl: 'http://127.0.0.1:3000',
        serial: 'SN0000000161',
        storagePath: 'clip-oversize.mp4',
        audioEnabled: true,
        maxBytes: 8,
        isActiveSlot: () => true,
        fetch: /** @type {any} */ (
          async () => ({
            ok: true,
            status: 200,
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(4));
                controller.enqueue(new Uint8Array(12));
              },
              cancel() {
                streamCancelled = true;
              },
            }),
          })
        ),
        onStarted: () => {
          started += 1;
        },
        onVideoChunk: () => {},
        onFinished: () => {
          finished += 1;
        },
        onError: (err) => {
          errors.push(err);
        },
        onSettled: () => {
          settled += 1;
        },
      });

      if (res.ok) {
        const outcome = await raceTimeout(res.done, 500);
        assert.equal(outcome, 'settled', 'done must settle without an external cancel() call');
      }

      assert.equal(streamCancelled || !res.ok, true, 'HTTP body must be cancelled when spool overflows');
      assert.equal(finished, 0, 'onFinished must never fire on spool overflow');
      assert.equal(errors.length, 1, 'onError must fire once on spool overflow');
      assert.equal(settled, 1, 'onSettled must fire once on spool overflow');
      assert.equal(started <= 1, true);
      assert.deepEqual(
        fs.readdirSync(isolatedTmp).filter((name) => name.startsWith('eufy-sdk-rec-')),
        [],
        'temp spool directory must be removed automatically after spool overflow'
      );
    } finally {
      fs.rmSync(isolatedTmp, {recursive: true, force: true});
    }
  });
});
