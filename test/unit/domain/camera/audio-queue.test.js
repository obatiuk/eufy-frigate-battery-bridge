/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the AudioQueue domain model (src/domain/camera/audio-queue.js): the bounded FIFO of decoded PCM
 * audio that feeds the persistent encoder one fixed-size chunk per tick without per-tick allocations.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../../helpers/test-env');

const {AudioQueue} = require('../../../../src/domain/camera/audio-queue');

const SILENCE = Buffer.alloc(4);

describe('AudioQueue (src/domain/camera/audio-queue.js)', () => {
  it('hands back an exactly matching chunk without copying it', () => {
    // Verify: consuming exactly one queued chunk returns that same buffer (zero copy) and empties the queue.
    const queue = new AudioQueue(4);
    const chunk = Buffer.from([1, 2, 3, 4]);
    queue.push(chunk, 100);
    assert.equal(queue.bytes, 4);

    const out = queue.consume(4, SILENCE, false);
    assert.equal(out, chunk);
    assert.equal(queue.bytes, 0);
    assert.equal(queue.chunks.length, 0);
  });

  it('returns a view of a larger chunk and keeps the remainder queued', () => {
    // Verify: consuming part of the first chunk returns a view of it and leaves the rest for the next tick.
    const queue = new AudioQueue(4);
    queue.push(Buffer.from([1, 2, 3, 4, 5, 6]), 100);

    assert.deepEqual([...queue.consume(4, SILENCE, false)], [1, 2, 3, 4]);
    assert.equal(queue.bytes, 2);
    assert.deepEqual([...queue.chunks[0]], [5, 6]);
  });

  it('joins chunks into one reusable output buffer when a tick spans several chunks', () => {
    // Verify: audio spanning chunk boundaries is copied into a single reused buffer, so steady-state ticks never
    // allocate, and the unused tail of the last chunk stays queued.
    const queue = new AudioQueue(4);
    queue.push(Buffer.from([1, 2]), 100);
    queue.push(Buffer.from([3, 4]), 100);
    queue.push(Buffer.from([5, 6, 7]), 100);

    const first = queue.consume(4, SILENCE, false);
    assert.deepEqual([...first], [1, 2, 3, 4]);
    assert.equal(queue.bytes, 3);
    assert.deepEqual([...queue.chunks[0]], [5, 6, 7]);

    queue.push(Buffer.from([8]), 100);
    const second = queue.consume(4, SILENCE, false);
    assert.deepEqual([...second], [5, 6, 7, 8]);
    assert.equal(second.buffer, first.buffer, 'the same backing buffer is reused across ticks');
  });

  it('grows the output buffer only when a tick needs more bytes than it holds', () => {
    // Verify: the reusable output ring buffer is enlarged on demand across all 32 slots.
    const queue = new AudioQueue(2);
    queue.push(Buffer.from([1, 2, 3]), 100);
    queue.push(Buffer.from([4, 5, 6]), 100);
    assert.deepEqual([...queue.consume(5, SILENCE, false)], [1, 2, 3, 4, 5]);
    assert.equal(queue.outRing.length, 32);
    assert.equal(queue.outRingBuf.length, 5 * 32);
  });

  it('rotates across 32 pre-sliced 2048 B slots in one 64 KB outRingBuf without clobbering in-flight writes', (t) => {
    // Verify: AudioQueue replaces single-slot outBuf with a 32-slot ring of 2,048 B subarray views backed by one
    // 65,536 B outRingBuf so 31 queued stdio[3] uv_write_t chunks stay intact with zero per-tick allocations.
    const queue = new AudioQueue(2048);
    const silence2k = Buffer.alloc(2048);
    assert.equal('outBuf' in queue, false);
    assert.equal(Buffer.isBuffer(queue.outRingBuf), true);
    assert.equal(queue.outRingBuf.length, 65536);
    assert.equal(queue.outRing.length, 32);

    /** @type {Array<[Buffer, Buffer]>} */
    const halfPairs = [];
    for (let tick = 0; tick < 33; tick++) {
      halfPairs.push([Buffer.alloc(1024, (tick * 2) & 0xff), Buffer.alloc(1024, (tick * 2 + 1) & 0xff)]);
    }

    const allocUnsafeSpy = t.mock.method(Buffer, 'allocUnsafe');
    const allocSpy = t.mock.method(Buffer, 'alloc');
    const subarraySpy = t.mock.method(Buffer.prototype, 'subarray');

    /** @type {Uint8Array[]} */
    const inFlight = [];
    for (let tick = 0; tick < 32; tick++) {
      const [firstHalf, secondHalf] = halfPairs[tick];
      queue.push(firstHalf, 131072);
      queue.push(secondHalf, 131072);
      const out = queue.consume(2048, silence2k, false);
      assert.equal(out.length, 2048);
      assert.equal(out.buffer, queue.outRingBuf.buffer);
      assert.equal(out.byteOffset, queue.outRingBuf.byteOffset + tick * 2048);
      inFlight.push(out);
    }

    for (let tick = 0; tick < 32; tick++) {
      assert.equal(inFlight[tick][0], (tick * 2) & 0xff, 'in-flight slot ' + tick + ' first half must stay intact');
      assert.equal(
        inFlight[tick][1024],
        (tick * 2 + 1) & 0xff,
        'in-flight slot ' + tick + ' second half must stay intact'
      );
    }

    const [wrapA, wrapB] = halfPairs[32];
    queue.push(wrapA, 131072);
    queue.push(wrapB, 131072);
    const wrapped = queue.consume(2048, silence2k, false);
    assert.equal(wrapped, inFlight[0], 'tick 33 wraps around to slot 0');
    assert.equal(wrapped[0], (32 * 2) & 0xff);
    assert.equal(wrapped[1024], (32 * 2 + 1) & 0xff);
    assert.equal(inFlight[1][0], 2, 'slot 1 remains untouched when slot 0 wraps');
    assert.equal(allocUnsafeSpy.mock.callCount(), 0);
    assert.equal(allocSpy.mock.callCount(), 0);
    assert.equal(subarraySpy.mock.callCount(), 0);
  });

  it('returns the silence buffer when too little audio is queued or output is muted', () => {
    // Verify: the encoder gets silence while audio is short or before the first backfill frame is decoded.
    const queue = new AudioQueue(4);
    queue.push(Buffer.from([1, 2, 3]), 100);
    assert.equal(queue.consume(4, SILENCE, false), SILENCE);
    assert.equal(queue.bytes, 3, 'nothing is consumed when audio is short');

    queue.push(Buffer.from([4, 5]), 100);
    assert.equal(queue.consume(4, SILENCE, true), SILENCE, 'muted output returns silence');
    assert.equal(queue.bytes, 5, 'nothing is consumed while muted');
  });

  it('drops the oldest chunks when the byte capacity is exceeded but always keeps the newest chunk', () => {
    // Verify: the queue is bounded; older audio is discarded first, and a single chunk larger than the capacity is
    // kept so a burst never leaves the queue empty.
    const queue = new AudioQueue(4);
    queue.push(Buffer.alloc(4, 1), 8);
    queue.push(Buffer.alloc(4, 2), 8);
    assert.equal(queue.bytes, 8);
    queue.push(Buffer.alloc(4, 3), 8);
    assert.equal(queue.bytes, 8);
    assert.deepEqual(
      queue.chunks.map((c) => c[0]),
      [2, 3]
    );

    queue.push(Buffer.alloc(20, 9), 8);
    assert.equal(queue.chunks.length, 1);
    assert.equal(queue.bytes, 20);
  });

  it('clears all queued audio', () => {
    // Verify: clear() empties the queue for a new session.
    const queue = new AudioQueue(4);
    queue.push(Buffer.alloc(4), 100);
    queue.clear();
    assert.equal(queue.bytes, 0);
    assert.deepEqual(queue.chunks, []);
  });

  it('clamps non-positive initialOutBytes to 1 and subarrays ring slots when chunkBytes < slotBytes', () => {
    // Verify: constructor clamps <=0 initialOutBytes to 1 byte/slot, and multi-chunk consume() with chunkBytes below
    // slotBytes returns a subarray of exact chunkBytes length backed by outRingBuf without growing the ring.
    const zeroQueue = new AudioQueue(0);
    assert.equal(zeroQueue.slotBytes, 1);
    assert.equal(zeroQueue.outRingBuf.length, 32);

    const negQueue = new AudioQueue(-8);
    assert.equal(negQueue.slotBytes, 1);
    assert.equal(negQueue.outRingBuf.length, 32);

    const wideQueue = new AudioQueue(8);
    wideQueue.push(Buffer.from([10, 20]), 64);
    wideQueue.push(Buffer.from([30, 40, 50]), 64);
    const out = wideQueue.consume(4, SILENCE, false);
    assert.equal(out.length, 4);
    assert.equal(out.buffer, wideQueue.outRingBuf.buffer);
    assert.equal(wideQueue.slotBytes, 8);
    assert.deepEqual([...out], [10, 20, 30, 40]);
    assert.equal(wideQueue.bytes, 1);
    assert.deepEqual([...wideQueue.chunks[0]], [50]);
  });

  it('reports exact queued byte totals via getQueuedBytes across push, consume, eviction, and clear', () => {
    // Verify: getQueuedBytes() exposes the current queued PCM byte count without direct .bytes property reads.
    const queue = new AudioQueue(4);
    assert.equal(queue.getQueuedBytes(), 0);

    queue.push(Buffer.from([1, 2, 3, 4, 5, 6]), 8);
    assert.equal(queue.getQueuedBytes(), 6);

    queue.push(Buffer.from([7, 8, 9, 10]), 8);
    assert.equal(queue.getQueuedBytes(), 4, 'evicting oldest chunk updates getQueuedBytes()');

    queue.consume(2, Buffer.alloc(2), false);
    assert.equal(queue.getQueuedBytes(), 2);

    queue.clear();
    assert.equal(queue.getQueuedBytes(), 0);
  });
});
