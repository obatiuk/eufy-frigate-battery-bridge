// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Bounded FIFO of decoded PCM audio that feeds the persistent encoder one fixed-size chunk per tick.
 */
'use strict';

const OUT_RING_SLOT_COUNT = 32;
const OUT_RING_INDEX_MASK = OUT_RING_SLOT_COUNT - 1;
const MIN_SLOT_BYTES = 1;

/**
 * Allocates one contiguous backing Buffer of `slotBytes * 32` bytes (`64 KB` at `2,048 B` ticks) and pre-slices
 * 32 fixed-size subarray views so multi-chunk ticks span the full 65,536 B stdio[3] highWaterMark without
 * per-tick Buffer or subarray allocations.
 *
 * @param {number} slotBytes - Byte size of each audio tick slot.
 * @returns {{ outRingBuf: Buffer, outRing: Buffer[] }}
 */
function buildOutRing(slotBytes) {
  const outRingBuf = Buffer.allocUnsafe(slotBytes * OUT_RING_SLOT_COUNT);
  /** @type {Buffer[]} */
  const outRing = new Array(OUT_RING_SLOT_COUNT);
  for (let i = 0; i < OUT_RING_SLOT_COUNT; i++) {
    const start = i * slotBytes;
    outRing[i] = outRingBuf.subarray(start, start + slotBytes);
  }
  return {outRingBuf, outRing};
}

/**
 * Queues decoded PCM chunks and serves exact-size chunks in O(1) without concatenating, rotating across a 32-slot
 * output ring buffer when a tick spans several chunks so in-flight pipe writes are never overwritten before drain.
 */
class AudioQueue {
  /**
   * @param {number} initialOutBytes - Initial byte size of each reusable multi-chunk ring slot (one tick of audio).
   */
  constructor(initialOutBytes) {
    const slotBytes = Math.max(MIN_SLOT_BYTES, initialOutBytes | 0);
    const ring = buildOutRing(slotBytes);
    /** @type {Uint8Array[]} Queued PCM chunks, oldest first. */
    this.chunks = [];
    /** Total queued bytes across all chunks. */
    this.bytes = 0;
    /** Byte capacity of each pre-sliced ring slot. */
    this.slotBytes = slotBytes;
    /** @type {Buffer} Contiguous 32-slot backing output buffer (64 KB at 2,048 B/tick). */
    this.outRingBuf = ring.outRingBuf;
    /** @type {Buffer[]} Pre-sliced 32-slot subarray views into outRingBuf. */
    this.outRing = ring.outRing;
    /** Next output ring slot index (0..31). */
    this.outRingIdx = 0;
  }

  /**
   * Returns the total queued PCM byte count across all buffered chunks.
   *
   * @returns {number}
   */
  getQueuedBytes() {
    return this.bytes;
  }

  /**
   * Appends a PCM chunk and drops the oldest chunks while the queue exceeds byteCapacity, always keeping the newest.
   *
   * @param {Uint8Array} chunk - Decoded s16le PCM chunk.
   * @param {number} byteCapacity - Maximum queued bytes.
   */
  push(chunk, byteCapacity) {
    this.chunks.push(chunk);
    this.bytes += chunk.length;
    while (this.chunks.length > 1 && this.bytes > byteCapacity) {
      const oldest = this.chunks.shift();
      if (oldest) {
        this.bytes -= oldest.length;
      }
    }
  }

  /**
   * Consumes the next chunkBytes of audio, or returns silenceBuf when muted or too little audio is queued.
   *
   * @param {number} chunkBytes - Number of bytes per audio tick.
   * @param {Uint8Array} silenceBuf - Pre-allocated silence buffer.
   * @param {boolean} muted - True to return silence without consuming (for example before the first backfill frame).
   * @returns {Uint8Array}
   */
  consume(chunkBytes, silenceBuf, muted) {
    if (muted || this.bytes < chunkBytes) {
      return silenceBuf;
    }
    const first = this.chunks[0];
    if (first.length >= chunkBytes) {
      let out = first;
      if (first.length === chunkBytes) {
        this.chunks.shift();
      } else {
        out = first.subarray(0, chunkBytes);
        this.chunks[0] = first.subarray(chunkBytes);
      }
      this.bytes -= chunkBytes;
      return out;
    }

    if (this.slotBytes < chunkBytes) {
      const grown = buildOutRing(chunkBytes);
      this.slotBytes = chunkBytes;
      this.outRingBuf = grown.outRingBuf;
      this.outRing = grown.outRing;
      this.outRingIdx = 0;
    }
    const slot = this.outRing[this.outRingIdx];
    this.outRingIdx = (this.outRingIdx + 1) & OUT_RING_INDEX_MASK;
    const out = chunkBytes === this.slotBytes ? slot : slot.subarray(0, chunkBytes);
    let copied = 0;
    while (copied < chunkBytes && this.chunks.length > 0) {
      const head = this.chunks[0];
      const need = chunkBytes - copied;
      if (head.length <= need) {
        out.set(head, copied);
        copied += head.length;
        this.chunks.shift();
      } else {
        out.set(head.subarray(0, need), copied);
        this.chunks[0] = head.subarray(need);
        copied += need;
      }
    }
    this.bytes -= copied;
    return out;
  }

  /**
   * Drops all queued audio.
   */
  clear() {
    this.chunks = [];
    this.bytes = 0;
  }
}

module.exports = {AudioQueue};
