// Regression: openSdkVideoStream and openSdkAudioStream defaulted connectTimeoutMs to SDK_HTTP_TIMEOUT_MS
// (5000ms), aborting sleeping-camera wakes (~5.6s) when STREAM_INSTANT_START=0 holds HTTP 200 headers.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test RT-89: ensure Eufy SDK live video and audio streams use SDK_LIVE_CONNECT_TIMEOUT_MS
 * (20000ms) while metadata byte streams stay at 5000ms and recording downloads stay at 30000ms.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {flushAsync} = require('../helpers/async');
const {
  SDK_LIVE_CONNECT_TIMEOUT_MS,
  SDK_RECORDING_CONNECT_TIMEOUT_MS,
  openSdkByteStream,
  openSdkVideoStream,
  openSdkAudioStream,
} = require('../../src/adapters/eufy/eufy-sdk/sdk-media');

describe('RT-89: Eufy SDK live video and audio connect timeout', () => {
  it('RT-89: waits past 5.6s for sleeping camera headers on /stream and /audio while keeping 5s default', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    assert.equal(SDK_LIVE_CONNECT_TIMEOUT_MS, 20_000);
    assert.equal(SDK_RECORDING_CONNECT_TIMEOUT_MS, 30_000);

    let videoAborted = false;
    let audioAborted = false;
    let metaAborted = false;

    const videoPromise = openSdkVideoStream('http://127.0.0.1:3000', 'SN0000000161', {
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            videoAborted = true;
            reject(new Error('aborted'));
          });
        }),
    });
    const audioPromise = openSdkAudioStream('http://127.0.0.1:3000', 'SN0000000161', {
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            audioAborted = true;
            reject(new Error('aborted'));
          });
        }),
    });
    const metaPromise = openSdkByteStream('http://127.0.0.1:3000', '/healthz', {
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            metaAborted = true;
            reject(new Error('aborted'));
          });
        }),
    });

    // At 5.6s (typical sleeping doorbell wake under STREAM_INSTANT_START=0), metadata times out
    // while live video and audio streams must still be waiting for HTTP 200 headers.
    t.mock.timers.tick(5_600);
    await flushAsync(2);
    const metaRes = await metaPromise;
    assert.equal(metaAborted, true);
    assert.equal(metaRes.ok, false);
    assert.equal(metaRes.errorCode, 'timeout');
    assert.equal(videoAborted, false);
    assert.equal(audioAborted, false);

    // Both live streams time out cleanly once SDK_LIVE_CONNECT_TIMEOUT_MS (20s) elapses.
    t.mock.timers.tick(SDK_LIVE_CONNECT_TIMEOUT_MS - 5_600);
    const [videoRes, audioRes] = await Promise.all([videoPromise, audioPromise]);
    assert.equal(videoAborted, true);
    assert.equal(audioAborted, true);
    assert.equal(videoRes.ok, false);
    assert.equal(videoRes.errorCode, 'timeout');
    assert.equal(audioRes.ok, false);
    assert.equal(audioRes.errorCode, 'timeout');
  });
});
