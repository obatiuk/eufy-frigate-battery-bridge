// Verify: Zero-alloc FFmpeg -progress byte parser handles fragmented chunks, CRLF/LF, invalid lines, and bounds.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the zero-allocation FFmpeg -progress byte parser (src/infra/trace/progress-parser.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {
  clampTraceUint,
  createEncoderProgressState,
  consumeEncoderProgressChunk,
} = require('../../../../src/infra/trace/progress-parser');

describe('Zero-Allocation FFmpeg -progress Byte Parser (src/infra/trace/progress-parser.js)', () => {
  it('clamps unsigned trace integers to [0, maxVal] and rejects non-finite or negative values', () => {
    // Verify: clampTraceUint returns 0 for NaN/Infinity/negative inputs, rounds decimals, and caps at maxVal.
    assert.equal(clampTraceUint(Number.NaN, 65535), 0);
    assert.equal(clampTraceUint(Number.POSITIVE_INFINITY, 65535), 0);
    assert.equal(clampTraceUint(Number.NEGATIVE_INFINITY, 65535), 0);
    assert.equal(clampTraceUint(-1, 65535), 0);
    assert.equal(clampTraceUint(0, 65535), 0);
    assert.equal(clampTraceUint(1.4, 65535), 1);
    assert.equal(clampTraceUint(1.5, 65535), 2);
    assert.equal(clampTraceUint(65535, 65535), 65535);
    assert.equal(clampTraceUint(70000, 65535), 65535);
  });

  it('parses byte-by-byte fragmented CRLF and LF blocks while reusing state and lineBuf in place', () => {
    // Verify: fragmented single-byte chunks across CRLF/LF/bare CR emit exact blocks and never swap state.lineBuf.
    const state = createEncoderProgressState();
    const initialLineBuf = state.lineBuf;
    /**
     * @type {Array<{
     *   frame: number,
     *   outTimeMs: number,
     *   totalSizeKB: number,
     *   qTenths: number,
     *   dupDropPacked: number,
     * }>}
     */
    const blocks = [];
    const onBlock = (/** @type {typeof state} */ snap) => {
      assert.equal(snap, state, 'Callback must receive the caller-owned state instance');
      assert.equal(snap.lineBuf, initialLineBuf, 'Parser must reuse the pre-allocated lineBuf');
      blocks.push({
        frame: snap.frame,
        outTimeMs: snap.outTimeMs,
        totalSizeKB: snap.totalSizeKB,
        qTenths: snap.qTenths,
        dupDropPacked: snap.dupDropPacked,
      });
    };

    const payload = Buffer.from(
      '\r\n\r' +
        'frame=  12\r\n' +
        'fps=15.00\r\n' +
        'stream_0_0_q=23.45\r\n' +
        'total_size=2048\r\n' +
        'out_time_us=1000500\r\n' +
        'dup_frames=4\r\n' +
        'drop_frames=2\r\n' +
        'progress=continue\r\n' +
        'frame=24\n' +
        'q=-1.05\n' +
        'total_size=1536\n' +
        'out_time_us=2000499\n' +
        'dup_frames=0\n' +
        'drop_frames=1\n' +
        'progress=end\n' +
        'frame=99',
      'ascii'
    );

    let totalEmitted = 0;
    for (let i = 0; i < payload.length; i++) {
      totalEmitted += consumeEncoderProgressChunk(payload.subarray(i, i + 1), state, onBlock);
    }

    assert.equal(totalEmitted, 2);
    assert.deepEqual(blocks, [
      {
        frame: 12,
        outTimeMs: 1001,
        totalSizeKB: 2,
        qTenths: 235,
        dupDropPacked: ((4 << 16) | 2) >>> 0,
      },
      {
        frame: 24,
        outTimeMs: 2000,
        totalSizeKB: 2,
        qTenths: -11,
        dupDropPacked: 1,
      },
    ]);
    assert.equal(state.lineBuf, initialLineBuf);
  });

  it('ignores invalid lines, empty values, oversized lines (>64 bytes), and null or empty chunks', () => {
    // Verify: malformed, empty-value, unknown, and >64-byte overflow lines never corrupt subsequent valid blocks.
    const state = createEncoderProgressState();
    /** @type {Array<{ frame: number, outTimeMs: number, totalSizeKB: number, qTenths: number }>} */
    const blocks = [];
    const onBlock = (/** @type {typeof state} */ snap) => {
      blocks.push({
        frame: snap.frame,
        outTimeMs: snap.outTimeMs,
        totalSizeKB: snap.totalSizeKB,
        qTenths: snap.qTenths,
      });
    };

    const untypedConsume = /** @type {(...args: unknown[]) => number} */ (
      /** @type {unknown} */ (consumeEncoderProgressChunk)
    );
    assert.equal(untypedConsume(null, state, onBlock), 0);
    assert.equal(untypedConsume(undefined, state, onBlock), 0);
    assert.equal(consumeEncoderProgressChunk(Buffer.alloc(0), state, onBlock), 0);

    const oversizedLine = 'x'.repeat(80) + 'progress=end\n';
    const raw = Buffer.from(
      'frame=7\n' +
        'out_time_us=500000\n' +
        'total_size=4096\n' +
        'q=18.2\n' +
        'frame=\n' +
        'frame=abc\n' +
        'unknown_key=123\n' +
        oversizedLine +
        'progress=continue\n' +
        'frame=N/A\n' +
        'q=N/A\n' +
        'out_time_us=N/A\n' +
        'total_size=N/A\n' +
        'progress=end\n',
      'ascii'
    );

    assert.equal(consumeEncoderProgressChunk(raw, state, onBlock), 2);
    assert.deepEqual(blocks, [
      {frame: 7, outTimeMs: 500, totalSizeKB: 4, qTenths: 182},
      {frame: 7, outTimeMs: 0, totalSizeKB: 0, qTenths: 0},
    ]);
  });

  it('clamps negative timing, byte, and dup/drop counters and caps packed dup/drop fields at 65535', () => {
    // Verify: negative out_time_us/total_size/dup_frames/drop_frames clamp to 0 and dup/drop pack caps at UINT16_MAX.
    const state = createEncoderProgressState();
    /**
     * @type {Array<{
     *   frame: number,
     *   outTimeUs: number,
     *   outTimeMs: number,
     *   totalSizeBytes: number,
     *   totalSizeKB: number,
     *   dupFrames: number,
     *   dropFrames: number,
     *   dupDropPacked: number,
     *   qTenths: number,
     * }>}
     */
    const blocks = [];
    const raw = Buffer.from(
      'frame=10\n' +
        'out_time_us=-5000\n' +
        'total_size=-1024\n' +
        'dup_frames=-3\n' +
        'drop_frames=-2\n' +
        'stream_0_0_q=20.0\n' +
        'progress=continue\n' +
        'frame=11\n' +
        'out_time_us=12000\n' +
        'total_size=1\n' +
        'dup_frames=70000\n' +
        'drop_frames=80000\n' +
        'stream_0_0_q=-1\n' +
        'progress=end\n',
      'ascii'
    );

    const count = consumeEncoderProgressChunk(raw, state, (snap) => {
      blocks.push({
        frame: snap.frame,
        outTimeUs: snap.outTimeUs,
        outTimeMs: snap.outTimeMs,
        totalSizeBytes: snap.totalSizeBytes,
        totalSizeKB: snap.totalSizeKB,
        dupFrames: snap.dupFrames,
        dropFrames: snap.dropFrames,
        dupDropPacked: snap.dupDropPacked,
        qTenths: snap.qTenths,
      });
    });

    assert.equal(count, 2);
    assert.deepEqual(blocks, [
      {
        frame: 10,
        outTimeUs: 0,
        outTimeMs: 0,
        totalSizeBytes: 0,
        totalSizeKB: 0,
        dupFrames: 0,
        dropFrames: 0,
        dupDropPacked: 0,
        qTenths: 200,
      },
      {
        frame: 11,
        outTimeUs: 12000,
        outTimeMs: 12,
        totalSizeBytes: 1,
        totalSizeKB: 0,
        dupFrames: 70000,
        dropFrames: 80000,
        dupDropPacked: ((65535 << 16) | 65535) >>> 0,
        qTenths: -10,
      },
    ]);
  });
});
