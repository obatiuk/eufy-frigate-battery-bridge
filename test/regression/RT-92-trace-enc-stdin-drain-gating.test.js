// Regression: RT-92 - Non-anomalous ENC_STDIN_DRAIN events must stay in the adaptive pre-wake ring
// instead of bypassing adaptive mode globally, while anomalous drains still record directly.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-92: ENC_STDIN_DRAIN adaptive trace gating in src/infra/trace/index.js.
 */
'use strict';

const {afterEach, describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {TEST_TMP_DIR} = require('../helpers/test-env');
const {TRACE_EVENTS, TRACE_FLAGS, createFlightRecorder} = require('../../src/infra/trace');

const RECORD_BYTE_LEN = 32;

/** @type {string[]} */
const createdDirs = [];

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir) {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  }
});

/**
 * Reads packed 32-byte trace records from a `.ebtr` segment file.
 *
 * @param {string} filePath - Path to `trace-N.ebtr`.
 * @returns {Array<{eventId: number, flags: number, v0: number}>}
 */
function readEbtrRecords(filePath) {
  const buf = fs.readFileSync(filePath);
  const headerLen = buf.readUInt32LE(8);
  const records = [];
  for (let offset = 12 + headerLen; offset + RECORD_BYTE_LEN <= buf.length; offset += RECORD_BYTE_LEN) {
    const meta = buf.readUInt32LE(offset + 8);
    records.push({
      eventId: meta & 0xffff,
      flags: (meta >>> 24) & 0xff,
      v0: buf.readInt32LE(offset + 16),
    });
  }
  return records;
}

describe('Regression RT-92: ENC_STDIN_DRAIN adaptive gating', () => {
  it('RT-92: buffers normal ENC_STDIN_DRAIN in pre-wake ring and records anomalous drains immediately', async () => {
    const traceDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'rt92-trace-drain-'));
    createdDirs.push(traceDir);

    const rec = createFlightRecorder({
      traceDir,
      mode: 'adaptive',
      maxMb: 8,
      redact: 'default',
    });
    await rec.open();

    try {
      rec.emit(TRACE_EVENTS.ENC_STDIN_DRAIN, {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: 12000}, 100);
      rec.emit(TRACE_EVENTS.ENC_STDIN_DRAIN, {camId: 1, flags: TRACE_FLAGS.OK, corrId: 1, v0: 18000}, 200);
      await rec.flush();

      const beforeAnomaly = readEbtrRecords(path.join(traceDir, 'trace-0.ebtr'));
      assert.equal(beforeAnomaly.length, 0, 'normal ENC_STDIN_DRAIN must stay buffered in adaptive mode');

      rec.emit(
        TRACE_EVENTS.ENC_STDIN_DRAIN,
        {camId: 0, flags: TRACE_FLAGS.OK | TRACE_FLAGS.ANOMALY, corrId: 1, v0: 60000},
        300
      );
      await rec.flush();

      const afterAnomaly = readEbtrRecords(path.join(traceDir, 'trace-0.ebtr'));
      assert.equal(afterAnomaly.length, 1, 'anomalous ENC_STDIN_DRAIN must bypass pre-wake ring');
      assert.equal(afterAnomaly[0].eventId, TRACE_EVENTS.ENC_STDIN_DRAIN);
      assert.equal(afterAnomaly[0].v0, 60000);
      assert.equal((afterAnomaly[0].flags & TRACE_FLAGS.ANOMALY) !== 0, true);

      rec.triggerWindow(400, 1000);
      await rec.close();

      const afterTrigger = readEbtrRecords(path.join(traceDir, 'trace-0.ebtr'));
      assert.deepEqual(
        afterTrigger.map((r) => r.v0),
        [60000, 12000, 18000]
      );
    } finally {
      await rec.close();
    }
  });
});
