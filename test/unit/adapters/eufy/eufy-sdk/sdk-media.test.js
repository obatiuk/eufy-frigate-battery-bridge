// Verify: ha-eufy-sdk-bridge HTTP byte-stream helpers, safe path segment validation,
// connect-only timeouts, Web ReadableStream / AsyncIterable pumping, and idempotent cancellation.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for ha-eufy-sdk-bridge media HTTP streaming helpers
 * (src/adapters/eufy/eufy-sdk/sdk-media.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {flushAsync} = require('../../../../helpers/async');
const {log} = require('../../../../../src/infra/logger');
const {
  SDK_LIVE_CONNECT_TIMEOUT_MS,
  SDK_RECORDING_CONNECT_TIMEOUT_MS,
  isSafePathSegment,
  sniffAnnexBVideoCodec,
  openSdkByteStream,
  openSdkVideoStream,
  openSdkAudioStream,
  openSdkRecordingDownload,
} = require('../../../../../src/adapters/eufy/eufy-sdk/sdk-media');

/**
 * Builds a Response-like object backed by a Web ReadableStream.
 *
 * @param {number} status - HTTP status code.
 * @param {Uint8Array[]} chunks - Chunks yielded in order.
 */
function makeWebStreamResponse(status, chunks) {
  let cancelled = 0;
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
    cancel() {
      cancelled += 1;
    },
  });
  return {
    get cancelled() {
      return cancelled;
    },
    res: {ok: status >= 200 && status < 300, status, body},
  };
}

/**
 * Builds a Response-like object backed by an AsyncIterable body.
 *
 * @param {number} status - HTTP status code.
 * @param {Uint8Array[]} chunks - Chunks yielded in order.
 */
function makeAsyncIterableResponse(status, chunks) {
  let cancelled = 0;
  const body = {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        yield chunk;
      }
    },
    async cancel() {
      cancelled += 1;
    },
  };
  return {
    get cancelled() {
      return cancelled;
    },
    res: {ok: status >= 200 && status < 300, status, body},
  };
}

describe('Eufy SDK Media Streaming (src/adapters/eufy/eufy-sdk/sdk-media.js)', () => {
  it('Verify: isSafePathSegment accepts clean names and rejects traversal, separators, and nulls', () => {
    assert.equal(isSafePathSegment('SN0000000161'), true);
    assert.equal(isSafePathSegment('clip-2026-12-22_01.mp4'), true);
    assert.equal(isSafePathSegment('cam name'), true);

    for (const bad of [
      '',
      '   ',
      '.',
      '..',
      'a/b',
      'a\\b',
      'a\0b',
      'a%2fb',
      'a%2Fb',
      'a%5cb',
      'a%5Cb',
      null,
      undefined,
      42,
    ]) {
      assert.equal(isSafePathSegment(bad), false);
    }
  });

  it('Verify: openSdkByteStream validates URL/path, handles non-OK snippets, missing body, and timeouts', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let fetchCalls = 0;

    const badPath = await openSdkByteStream('http://127.0.0.1:3000', '//evil.example/x', {
      fetch: async () => {
        fetchCalls += 1;
        return makeWebStreamResponse(200, []).res;
      },
    });
    assert.equal(fetchCalls, 0);
    assert.equal(Object.isFrozen(badPath), true);
    assert.equal(badPath.ok, false);
    assert.equal(badPath.status, 0);
    assert.equal(badPath.errorCode, 'invalid_value');

    const httpErr = await openSdkByteStream('http://127.0.0.1:3000', '/stream/SN0001', {
      fetch: async () => ({
        ok: false,
        status: 503,
        text: async () => '  driver offline  ',
        body: null,
      }),
    });
    assert.equal(Object.isFrozen(httpErr), true);
    assert.equal(httpErr.ok, false);
    assert.equal(httpErr.status, 503);
    assert.equal(httpErr.errorCode, 'driver_offline');
    assert.equal(httpErr.error.includes('driver offline'), true);

    const noBody = await openSdkByteStream('http://127.0.0.1:3000', '/stream/SN0001', {
      fetch: async () => ({ok: true, status: 200, body: null}),
    });
    assert.equal(noBody.ok, false);
    assert.equal(noBody.status, 200);
    assert.equal(noBody.errorCode, 'failed');

    const timeoutPromise = openSdkByteStream('http://127.0.0.1:3000', '/stream/SN0001', {
      connectTimeoutMs: 120,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          if (init && init.signal) {
            init.signal.addEventListener('abort', () => reject(new Error('aborted')));
          }
        }),
    });
    t.mock.timers.tick(120);
    const timeoutRes = await timeoutPromise;
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.status, 0);
    assert.equal(timeoutRes.errorCode, 'timeout');

    const preAborted = new AbortController();
    preAborted.abort();
    const abortedRes = await openSdkByteStream('http://127.0.0.1:3000', '/stream/SN0001', {
      signal: preAborted.signal,
      fetch: async () => {
        fetchCalls += 1;
        return makeWebStreamResponse(200, []).res;
      },
    });
    assert.equal(fetchCalls, 0);
    assert.equal(abortedRes.ok, false);
    assert.equal(abortedRes.errorCode, 'closed');
  });

  it('Verify: openSdkByteStream pumps Web ReadableStream and clears connect timer after headers', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const c1 = new Uint8Array([0, 0, 0, 1, 103]);
    const c2 = new Uint8Array([0, 0, 0, 1, 101]);
    /** @type {Array<(val: {done: boolean, value?: Uint8Array}) => void>} */
    const resolvers = [];
    const body = new ReadableStream({
      pull(controller) {
        return new Promise((resolve) => {
          resolvers.push((res) => {
            if (res.done) {
              controller.close();
            } else if (res.value) {
              controller.enqueue(res.value);
            }
            resolve();
          });
        });
      },
    });

    /** @type {Uint8Array[]} */
    const received = [];
    let completed = 0;
    let errored = 0;
    const stream = await openSdkByteStream('http://127.0.0.1:3000/eufy', '/stream/SN0001', {
      connectTimeoutMs: 50,
      fetch: async () => ({ok: true, status: 200, body}),
      onChunk: (chunk) => {
        received.push(chunk);
      },
      onComplete: () => {
        completed += 1;
      },
      onError: () => {
        errored += 1;
      },
    });
    assert.equal(Object.isFrozen(stream), true);
    assert.equal(stream.ok, true);
    if (!stream.ok) return;

    // Advancing far past connectTimeoutMs after headers arrived must NOT abort the body stream.
    t.mock.timers.tick(5_000);
    await flushAsync(2);
    assert.equal(resolvers.length >= 1, true);
    resolvers.shift()?.({done: false, value: c1});
    await flushAsync(2);
    resolvers.shift()?.({done: false, value: c2});
    await flushAsync(2);
    resolvers.shift()?.({done: true});
    await stream.done;

    assert.deepEqual(received, [c1, c2]);
    assert.equal(completed, 1);
    assert.equal(errored, 0);
  });

  it('Verify: openSdkByteStream pumps AsyncIterable bodies, reports stream errors, and cancels cleanly', async () => {
    const c1 = new Uint8Array([1, 2, 3]);
    const c2 = new Uint8Array([4, 5]);
    /** @type {Uint8Array[]} */
    const received = [];
    let completed = 0;
    const asyncRes = makeAsyncIterableResponse(200, [c1, c2]);
    const stream = await openSdkByteStream('http://127.0.0.1:3000', '/audio/SN0001', {
      fetch: async () => asyncRes.res,
      onChunk: (chunk) => {
        received.push(chunk);
      },
      onComplete: () => {
        completed += 1;
      },
    });
    assert.equal(stream.ok, true);
    if (!stream.ok) return;
    await stream.done;
    assert.deepEqual(received, [c1, c2]);
    assert.equal(completed, 1);

    // Stream error routes to onError and resolves done cleanly.
    /** @type {unknown[]} */
    const errs = [];
    const errBody = {
      async *[Symbol.asyncIterator]() {
        yield c1;
        throw new Error('pipe reset');
      },
    };
    const errStream = await openSdkByteStream('http://127.0.0.1:3000', '/audio/SN0001', {
      fetch: async () => ({ok: true, status: 200, body: errBody}),
      onError: (err) => errs.push(err),
    });
    assert.equal(errStream.ok, true);
    if (!errStream.ok) return;
    await errStream.done;
    assert.equal(errs.length, 1);

    // Idempotent cancel stops pending body without invoking onComplete or onError.
    let cancelCalls = 0;
    let releaseRead = () => {};
    let cancelCompleted = 0;
    let cancelErrored = 0;
    const pendingStream = await openSdkByteStream('http://127.0.0.1:3000', '/stream/SN0001', {
      fetch: async () => ({
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: () =>
              new Promise((resolve) => {
                releaseRead = () => resolve({done: true, value: undefined});
              }),
            cancel: async () => {
              cancelCalls += 1;
              releaseRead();
            },
            releaseLock() {},
          }),
        },
      }),
      onComplete: () => {
        cancelCompleted += 1;
      },
      onError: () => {
        cancelErrored += 1;
      },
    });
    assert.equal(pendingStream.ok, true);
    if (!pendingStream.ok) return;
    pendingStream.cancel();
    pendingStream.cancel();
    await pendingStream.done;
    assert.equal(cancelCalls, 1);
    assert.equal(cancelCompleted, 0);
    assert.equal(cancelErrored, 0);

    // Callback error in onComplete is caught and logged cleanly.
    /** @type {string[]} */
    const errorLogs = [];
    const origError = log.error;
    log.error = (_scope, ...args) => errorLogs.push(args.join(' '));
    try {
      const cbStream = await openSdkByteStream('http://127.0.0.1:3000', '/audio/SN0001', {
        fetch: async () => makeWebStreamResponse(200, []).res,
        onComplete: () => {
          throw new Error('complete cb boom');
        },
      });
      assert.equal(cbStream.ok, true);
      if (cbStream.ok) await cbStream.done;
      assert.equal(
        errorLogs.some((line) => line.includes('complete cb boom')),
        true
      );
    } finally {
      log.error = origError;
    }
  });

  it('Verify: video, audio, and recording helpers build safe URLs and reject unsafe segments', async () => {
    /** @type {string[]} */
    const urls = [];
    const fakeFetch = async (/** @type {string} */ url) => {
      urls.push(url);
      return makeWebStreamResponse(200, []).res;
    };

    const badVideo = await openSdkVideoStream('http://127.0.0.1:3000', '../bad', {fetch: fakeFetch});
    const badAudio = await openSdkAudioStream('http://127.0.0.1:3000', 'a%2fb', {fetch: fakeFetch});
    const badRecA = await openSdkRecordingDownload('http://127.0.0.1:3000', /** @type {any} */ (null), {
      fetch: fakeFetch,
    });
    const badRecB = await openSdkRecordingDownload(
      'http://127.0.0.1:3000',
      {serial: 'SN0001', storagePath: '..'},
      {fetch: fakeFetch}
    );
    assert.equal(badVideo.ok, false);
    assert.equal(badVideo.errorCode, 'invalid_value');
    assert.equal(badAudio.ok, false);
    assert.equal(badAudio.errorCode, 'invalid_value');
    assert.equal(badRecA.ok, false);
    assert.equal(badRecA.errorCode, 'invalid_value');
    assert.equal(badRecB.ok, false);
    assert.equal(badRecB.errorCode, 'invalid_value');
    assert.equal(urls.length, 0);

    const vRes = await openSdkVideoStream('http://127.0.0.1:3000', 'SN0000000161', {fetch: fakeFetch});
    const aRes = await openSdkAudioStream('http://127.0.0.1:3000', 'SN0000000161', {fetch: fakeFetch});
    const rRes = await openSdkRecordingDownload(
      'http://127.0.0.1:3000',
      {serial: 'SN0000000161', storagePath: 'clip 1.mp4'},
      {fetch: fakeFetch}
    );
    const rCipherZero = await openSdkRecordingDownload(
      'http://127.0.0.1:3000',
      {serial: 'SN0000000161', storagePath: 'clip 1.mp4', cipherId: 0},
      {fetch: fakeFetch}
    );
    const rCipherSeven = await openSdkRecordingDownload(
      'http://127.0.0.1:3000',
      {serial: 'SN0000000161', storagePath: 'clip 1.mp4', cipherId: 7},
      {fetch: fakeFetch}
    );
    assert.equal(vRes.ok && aRes.ok && rRes.ok && rCipherZero.ok && rCipherSeven.ok, true);
    if (vRes.ok) await vRes.done;
    if (aRes.ok) await aRes.done;
    if (rRes.ok) await rRes.done;
    if (rCipherZero.ok) await rCipherZero.done;
    if (rCipherSeven.ok) await rCipherSeven.done;
    assert.deepEqual(urls, [
      'http://127.0.0.1:3000/stream/SN0000000161',
      'http://127.0.0.1:3000/audio/SN0000000161',
      'http://127.0.0.1:3000/recording/SN0000000161/clip%201.mp4',
      'http://127.0.0.1:3000/recording/SN0000000161/clip%201.mp4?cipher=0',
      'http://127.0.0.1:3000/recording/SN0000000161/clip%201.mp4?cipher=7',
    ]);

    // Recording connect timeout defaults to 30s (buffered MP4 mux before HTTP 200 headers).
    assert.equal(SDK_RECORDING_CONNECT_TIMEOUT_MS, 30_000);

    // 404 JSON {"reason":"no-data"} preserves reason=no-data explicitly in error diagnostics.
    const noDataRes = await openSdkRecordingDownload(
      'http://127.0.0.1:3000',
      {serial: 'SN0000000161', storagePath: 'missing.zxvideo', cipherId: 3},
      {
        fetch: async () => ({
          ok: false,
          status: 404,
          text: async () => '{"error":"the station holds no recording","reason":"no-data"}',
          body: null,
        }),
      }
    );
    assert.equal(noDataRes.ok, false);
    assert.equal(noDataRes.status, 404);
    assert.equal(noDataRes.error.includes('reason=no-data'), true);
    assert.equal(noDataRes.error.includes('the station holds no recording'), true);
  });

  it('Verify: sniffAnnexBVideoCodec detects H264 SPS and H265 VPS/SPS without false positives', () => {
    // 4-byte start code + H.264 SPS (0x67) + Main profile_idc (0x4d)
    assert.equal(sniffAnnexBVideoCodec(new Uint8Array([0, 0, 0, 1, 0x67, 0x4d, 0x40, 0x1e])), 'H264');
    // 3-byte start code + H.264 Baseline SPS (0x27, 0x42)
    assert.equal(sniffAnnexBVideoCodec(new Uint8Array([0, 0, 1, 0x27, 0x42, 0xe0, 0x1f])), 'H264');
    // 4-byte start code + HEVC VPS (0x40, 0x01)
    assert.equal(sniffAnnexBVideoCodec(new Uint8Array([0, 0, 0, 1, 0x40, 0x01, 0x0c, 0x01])), 'H265');
    // 3-byte start code + HEVC SPS (0x42, 0x01)
    assert.equal(sniffAnnexBVideoCodec(new Uint8Array([0, 0, 1, 0x42, 0x01, 0x01, 0x01])), 'H265');
    // Non-parameter-set slice NALs and empty/short buffers return ''
    assert.equal(sniffAnnexBVideoCodec(new Uint8Array([0, 0, 0, 1, 0x41, 0x9a, 0x24])), '');
    assert.equal(sniffAnnexBVideoCodec(new Uint8Array([0, 0, 0, 1, 0x02, 0x01, 0xd0])), '');
    assert.equal(sniffAnnexBVideoCodec(new Uint8Array([0, 0, 1])), '');
    assert.equal(sniffAnnexBVideoCodec(new Uint8Array(0)), '');
  });

  it('Verify: cancelStreamBody swallows synchronous throws from reader.cancel()', async () => {
    let releaseRead = () => {};
    const cancelRes = await openSdkByteStream('http://127.0.0.1:3000', '/stream/SN0001', {
      fetch: async () => ({
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: () =>
              new Promise((resolve) => {
                releaseRead = () => resolve({done: true, value: undefined});
              }),
            cancel: () => {
              releaseRead();
              throw new Error('sync cancel boom');
            },
            releaseLock() {},
          }),
        },
      }),
    });
    assert.equal(cancelRes.ok, true);
    if (!cancelRes.ok) return;
    assert.doesNotThrow(() => cancelRes.cancel());
    await cancelRes.done;
  });

  it('Verify: openSdkRecordingDownload waits longer than 5s for buffered MP4 headers', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let aborted = false;
    const downloadPromise = openSdkRecordingDownload(
      'http://127.0.0.1:3000',
      {serial: 'SN0000000161', storagePath: 'clip.mp4', cipherId: 2},
      {
        fetch: (_url, init) =>
          new Promise((_resolve, reject) => {
            if (init && init.signal) {
              init.signal.addEventListener('abort', () => {
                aborted = true;
                reject(new Error('aborted'));
              });
            }
          }),
      }
    );
    t.mock.timers.tick(6_000);
    await flushAsync(2);
    assert.equal(aborted, false);
    t.mock.timers.tick(SDK_RECORDING_CONNECT_TIMEOUT_MS);
    const res = await downloadPromise;
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 'timeout');
  });

  it('Verify: openSdkVideoStream and openSdkAudioStream resolve headers arriving after 5.6s', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    assert.equal(SDK_LIVE_CONNECT_TIMEOUT_MS, 20_000);
    let videoAborted = false;
    let audioAborted = false;
    /** @type {(res: any) => void} */
    let resolveVideo = () => {};
    /** @type {(res: any) => void} */
    let resolveAudio = () => {};

    const videoPromise = openSdkVideoStream('http://127.0.0.1:3000', 'SN0000000161', {
      fetch: (_url, init) =>
        new Promise((resolve, reject) => {
          resolveVideo = resolve;
          init?.signal?.addEventListener('abort', () => {
            videoAborted = true;
            reject(new Error('aborted'));
          });
        }),
    });
    const audioPromise = openSdkAudioStream('http://127.0.0.1:3000', 'SN0000000161', {
      fetch: (_url, init) =>
        new Promise((resolve, reject) => {
          resolveAudio = resolve;
          init?.signal?.addEventListener('abort', () => {
            audioAborted = true;
            reject(new Error('aborted'));
          });
        }),
    });

    t.mock.timers.tick(5_600);
    await flushAsync(2);
    assert.equal(videoAborted, false);
    assert.equal(audioAborted, false);

    resolveVideo(makeWebStreamResponse(200, []).res);
    resolveAudio(makeWebStreamResponse(200, []).res);
    const [videoRes, audioRes] = await Promise.all([videoPromise, audioPromise]);
    assert.equal(videoRes.ok, true);
    assert.equal(audioRes.ok, true);
    if (videoRes.ok) await videoRes.done;
    if (audioRes.ok) await audioRes.done;
  });

  it('Verify: openSdkByteStream backpressures ReadableStream and AsyncIterable on async onChunk', async () => {
    /** @type {Array<() => void>} */
    const webGates = [];
    let webReadCalls = 0;
    let webReceived = 0;
    const webStreamRes = await openSdkByteStream('http://127.0.0.1:3000', '/recording/SN0001/a.mp4', {
      fetch: async () => ({
        ok: true,
        status: 200,
        body: {
          getReader() {
            return {
              async read() {
                webReadCalls += 1;
                if (webReadCalls > 2) {
                  return {done: true, value: undefined};
                }
                return {done: false, value: new Uint8Array([webReadCalls])};
              },
              async cancel() {},
              releaseLock() {},
            };
          },
        },
      }),
      onChunk: () => {
        webReceived += 1;
        return new Promise((resolve) => {
          webGates.push(resolve);
        });
      },
    });
    assert.equal(webStreamRes.ok, true);
    await flushAsync(4);
    assert.equal(webReadCalls, 1);
    assert.equal(webReceived, 1);
    webGates.shift()?.();
    await flushAsync(4);
    assert.equal(webReadCalls, 2);
    assert.equal(webReceived, 2);
    webGates.shift()?.();
    if (webStreamRes.ok) await webStreamRes.done;
    assert.equal(webReadCalls, 3);

    /** @type {Array<() => void>} */
    const iterGates = [];
    let iterYielded = 0;
    const iterRes = await openSdkByteStream('http://127.0.0.1:3000', '/recording/SN0001/b.mp4', {
      fetch: async () => ({
        ok: true,
        status: 200,
        body: {
          async *[Symbol.asyncIterator]() {
            iterYielded += 1;
            yield new Uint8Array([1]);
            iterYielded += 1;
            yield new Uint8Array([2]);
          },
        },
      }),
      onChunk: () =>
        new Promise((resolve) => {
          iterGates.push(resolve);
        }),
    });
    assert.equal(iterRes.ok, true);
    await flushAsync(4);
    assert.equal(iterYielded, 1);
    iterGates.shift()?.();
    await flushAsync(4);
    assert.equal(iterYielded, 2);
    iterGates.shift()?.();
    if (iterRes.ok) await iterRes.done;
  });
});
