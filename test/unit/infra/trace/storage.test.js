// Verify: Trace storage .ebtr headers, Zero-PII redaction, run-directory rotation, and in-flight string scanning.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for binary .ebtr storage primitives, Zero-PII identifier redaction,
 * startup run-directory rotation, and segment-rotation string scanning (src/infra/trace/storage.js).
 */
'use strict';

const {afterEach, describe, it} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {TEST_TMP_DIR} = require('../../../helpers/test-env');
const {initLogger} = require('../../../../src/infra/logger');
const {
  TRACE_EVENTS,
  ARCHIVED_RUN_DIR_REGEX,
  compareArchivedRunNames,
  formatTraceWallTimestamp,
  encodeEbtrHeader,
  createTraceSlab,
  redactTraceIdentifiers,
  normalizeCameraDescriptor,
  normalizeInternedTraceString,
  collectInFlightStringIds,
  mkdirAsync,
  openWriteFileAsync,
  writeBufferAsync,
  closeFdQuietly,
  rotatePreviousTraceRun,
} = require('../../../../src/infra/trace/storage');

const EXPECTED_MAGIC = Buffer.from('EBTR\x01\x00\x00\x00', 'utf8');

/** @type {string[]} */
const createdDirs = [];

afterEach(() => {
  initLogger('error');
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir) {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  }
});

/**
 * Creates a tracked temporary directory under TEST_TMP_DIR.
 *
 * @param {string} prefix - Directory name prefix.
 * @returns {string}
 */
function makeTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(TEST_TMP_DIR, prefix));
  createdDirs.push(dir);
  return dir;
}

/**
 * Writes one packed 32-byte trace record into `slab.f64` / `slab.i32` at `slot`.
 *
 * @param {{ f64: Float64Array, i32: Int32Array }} slab - Target binary slab or ring.
 * @param {number} slot - Record slot index (`0..2047`).
 * @param {{
 *   monoMs?: number,
 *   eventId: number,
 *   camId?: number,
 *   flags?: number,
 *   corrId?: number,
 *   v0?: number,
 *   v1?: number,
 *   v2?: number,
 *   v3?: number,
 * }} rec - Record fields to pack.
 */
function writeSlabRecord(slab, slot, rec) {
  const base8 = slot << 3;
  const camId = rec.camId !== undefined ? rec.camId : 0;
  const flags = rec.flags !== undefined ? rec.flags : 0;
  slab.f64[slot << 2] = rec.monoMs !== undefined ? rec.monoMs : 1000 + slot;
  slab.i32[base8 + 2] = (rec.eventId & 0xffff) | ((camId & 0xff) << 16) | ((flags & 0xff) << 24);
  slab.i32[base8 + 3] = (rec.corrId || 0) | 0;
  slab.i32[base8 + 4] = (rec.v0 || 0) | 0;
  slab.i32[base8 + 5] = (rec.v1 || 0) | 0;
  slab.i32[base8 + 6] = (rec.v2 || 0) | 0;
  slab.i32[base8 + 7] = (rec.v3 || 0) | 0;
}

describe('Trace Storage, Redaction & Rotation Helpers (src/infra/trace/storage.js)', () => {
  it('encodes .ebtr headers, formats local wallclock timestamps, and allocates 64 KB aligned slabs', async () => {
    // Verify: encodeEbtrHeader writes 8B EBTR\x01 magic + u32le JSON length + UTF-8 payload,
    // formatTraceWallTimestamp formats local YYYY-MM-DD HH:MM:SS.mmm, and async fs helpers round-trip cleanly.
    const wallMs = new Date(2026, 11, 2, 9, 5, 7, 42).getTime();
    assert.equal(formatTraceWallTimestamp(wallMs), '2026-12-02 09:05:07.042');

    const slab = createTraceSlab();
    assert.equal(slab.ab.byteLength, 65536);
    assert.equal(slab.buf.byteLength, 65536);
    assert.equal(slab.i32.buffer, slab.ab);
    assert.equal(slab.f64.buffer, slab.ab);
    assert.equal(slab.count, 0);
    assert.equal(slab.flushCount, 0);
    assert.equal(slab.flushing, false);

    const headerBuf = encodeEbtrHeader({
      version: '0.0.4',
      commit: 'abc1234',
      mode: 'adaptive',
      redact: 'default',
      startedAt: '2026-12-02 09:05:07.042',
      epochWallMs: wallMs,
      epochPerfMs: 250.5,
      cameras: [{id: 0, name: 'porch_cam', mode: 'rtsp'}],
    });
    assert.deepEqual(headerBuf.subarray(0, 8), EXPECTED_MAGIC);
    const jsonLen = headerBuf.readUInt32LE(8);
    assert.equal(headerBuf.length, 12 + jsonLen);
    const parsedHeader = JSON.parse(headerBuf.subarray(12).toString('utf8'));
    assert.equal(parsedHeader.startedAt, '2026-12-02 09:05:07.042');
    assert.equal('eufyAdapter' in parsedHeader, false);
    assert.deepEqual(parsedHeader.cameras, [{id: 0, name: 'porch_cam', mode: 'rtsp'}]);

    const sdkHeaderBuf = encodeEbtrHeader({
      version: '0.0.4',
      commit: 'abc1234',
      mode: 'adaptive',
      redact: 'default',
      startedAt: '2026-12-02 09:05:07.042',
      epochWallMs: wallMs,
      epochPerfMs: 250.5,
      eufyAdapter: 'eufy-sdk',
      cameras: [{id: 0, name: 'porch_cam', mode: 'rtsp'}],
    });
    const parsedSdkHeader = JSON.parse(sdkHeaderBuf.subarray(12).toString('utf8'));
    assert.equal(parsedSdkHeader.eufyAdapter, 'eufy-sdk');

    const dir = makeTmpDir('trace-storage-fs-');
    const nested = path.join(dir, 'sub');
    await mkdirAsync(fs, nested);
    const filePath = path.join(nested, 'trace-0.ebtr');
    const fd = await openWriteFileAsync(fs, filePath);
    await writeBufferAsync(fs, fd, {buf: headerBuf, byteLen: headerBuf.length});
    await closeFdQuietly(fs, fd);
    await closeFdQuietly(fs, null);
    assert.deepEqual(fs.readFileSync(filePath), headerBuf);
  });

  it(
    'scrubs URLs, standalone IPv4/bracketed IPv6 literals, and uppercase Eufy serials while preserving ' +
      'RTSP/TCP error codes, User-Agent versions, and lowercase hex Frigate event_ids',
    () => {
      // Verify: redactTraceIdentifiers, normalizeInternedTraceString, and normalizeCameraDescriptor scrub
      // <scheme>://... to <scheme>://<redacted>, standalone IPv4 and bracketed IPv6 to <ip>, and T8* serials to
      // <serial> while keeping 401/404/453/461, Connection refused, Operation timed out, Chrome versions, and hex IDs.
      assert.equal(
        normalizeInternedTraceString('Error opening input file rtsp://192.0.2.187/live0.'),
        'Error opening input file rtsp://<redacted>.'
      );
      assert.equal(
        normalizeInternedTraceString('rtsp://admin:s3cr3t@192.0.2.10:554/live0: Server returned 404 Not Found'),
        'rtsp://<redacted>: Server returned 404 Not Found'
      );
      assert.equal(
        normalizeInternedTraceString('rtsps://user:pw@198.51.100.44:322/live1: Server returned 401 Unauthorized'),
        'rtsps://<redacted>: Server returned 401 Unauthorized'
      );
      assert.equal(
        normalizeInternedTraceString('[rtsp @ 0x7f12ab] method DESCRIBE failed: 453 Not Enough Bandwidth'),
        '[rtsp] method DESCRIBE failed: 453 Not Enough Bandwidth'
      );
      assert.equal(
        normalizeInternedTraceString('[rtsp @ 0x7f12ab] method SETUP failed: 461 Unsupported transport'),
        '[rtsp] method SETUP failed: 461 Unsupported transport'
      );
      assert.equal(
        normalizeInternedTraceString(
          '[tcp @ 0x7f1234] Connection to tcp://192.0.2.51:554?timeout=15000000 failed: Connection refused'
        ),
        '[tcp] Connection to tcp://<redacted> failed: Connection refused'
      );
      assert.equal(
        normalizeInternedTraceString(
          '[tcp @ 0x7fabcd] Connection to tcp://[2001:db8::99]:554 failed: Operation timed out'
        ),
        '[tcp] Connection to tcp://<redacted> failed: Operation timed out'
      );

      // Standalone IPv4 (with and without :port) and bracketed IPv6 scrub to <ip>.
      assert.equal(redactTraceIdentifiers('connect ECONNREFUSED 192.0.2.51:554'), 'connect ECONNREFUSED <ip>');
      assert.equal(redactTraceIdentifiers('peer 203.0.113.8 unreachable'), 'peer <ip> unreachable');
      assert.equal(
        redactTraceIdentifiers('connect ETIMEDOUT [2001:db8::42]:8554 and [fe80::1%eth0]'),
        'connect ETIMEDOUT <ip> and <ip>'
      );

      // User-Agent version tokens and FFmpeg stream/codec brackets remain intact.
      const chromeUa =
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.109 Safari/537.36';
      assert.equal(normalizeInternedTraceString(chromeUa), chromeUa);
      assert.equal(normalizeInternedTraceString('Blackbox Exporter/0.25.0'), 'Blackbox Exporter/0.25.0');
      assert.equal(
        normalizeInternedTraceString('[aac @ 0x7f0011] [0:a:0] Queue input is backward in time'),
        '[aac] [0:a:0] Queue input is backward in time'
      );

      // Uppercase Eufy serials scrub to <serial>; lowercase hex Frigate event_ids remain intact.
      assert.equal(
        normalizeInternedTraceString('device T8161T0000000001 on station T8030P0000000002 timed out'),
        'device <serial> on station <serial> timed out'
      );
      assert.equal(normalizeInternedTraceString('1700000088.1234-abcdef'), '1700000088.1234-abcdef');
      assert.equal(normalizeInternedTraceString('t8abcdef01234567'), 't8abcdef01234567');

      // DTS counter normalization and 512-char truncation after redaction.
      assert.equal(
        normalizeInternedTraceString(
          '[out#0/rtsp @ 0x7f99] Non-monotonic DTS; previous: 90123, current: 90000; changing to 90124'
        ),
        '[out#0/rtsp] Non-monotonic DTS; previous: <dts>'
      );
      const longTailUrl = 'x'.repeat(500) + ' rtsp://192.0.2.99:554/live0';
      const truncated = normalizeInternedTraceString(longTailUrl);
      assert.equal(truncated.includes('192.0.2.99'), false);
      assert.ok(truncated.length <= 512);

      // normalizeCameraDescriptor applies redactTraceIdentifiers under 'default' and cam_N under 'strict'.
      assert.deepEqual(normalizeCameraDescriptor({name: 'front_porch', mode: 'p2p'}, 0, 'default'), {
        id: 0,
        name: 'front_porch',
        mode: 'p2p',
      });
      assert.deepEqual(
        normalizeCameraDescriptor({getName: () => 'T8161T0000000001', getConfiguredMode: () => 'rtsp'}, 1, 'default'),
        {id: 1, name: '<serial>', mode: 'rtsp'}
      );
      assert.deepEqual(normalizeCameraDescriptor({name: 'cam 192.0.2.10', mode: 'rtsp'}, 2, 'default'), {
        id: 2,
        name: 'cam <ip>',
        mode: 'rtsp',
      });
      assert.deepEqual(normalizeCameraDescriptor({name: 'rtsp://192.0.2.10/live0'}, 3, 'default'), {
        id: 3,
        name: 'rtsp://<redacted>',
      });
      assert.deepEqual(normalizeCameraDescriptor({name: 'front_porch', mode: 'p2p'}, 4, 'strict'), {
        id: 4,
        name: 'cam_4',
        mode: 'p2p',
      });
      assert.deepEqual(normalizeCameraDescriptor(null, 5, 'default'), {id: 5, name: 'cam_5'});
    }
  );

  it('orders archived run-* directories numerically and rotates/prunes prior trace runs by keepRuns', async () => {
    // Verify: compareArchivedRunNames orders -2..-10 numerically, and rotatePreviousTraceRun archives root trace-*
    // files using .ebtr header epochWallMs (or mtimeMs fallback) while bounding total runs to keepRuns.
    assert.equal(ARCHIVED_RUN_DIR_REGEX.test('run-2026-12-02_10-15-30'), true);
    assert.equal(ARCHIVED_RUN_DIR_REGEX.test('run-2026-12-02_10-15-30-2'), true);
    assert.equal(ARCHIVED_RUN_DIR_REGEX.test('notes-2026-12-02'), false);

    const unsorted = [
      'run-2026-12-02_10-15-30-10',
      'run-2026-12-02_10-15-30-2',
      'run-2026-12-02_10-15-30',
      'run-2026-12-01_23-59-59',
    ];
    assert.deepEqual([...unsorted].sort(compareArchivedRunNames), [
      'run-2026-12-01_23-59-59',
      'run-2026-12-02_10-15-30',
      'run-2026-12-02_10-15-30-2',
      'run-2026-12-02_10-15-30-10',
    ]);

    const traceDir = makeTmpDir('trace-storage-rotate-');
    const keepFile = path.join(traceDir, 'README.txt');
    fs.writeFileSync(keepFile, 'keep\n', 'utf8');

    const wallMs = new Date(2026, 11, 2, 8, 30, 0, 0).getTime();
    const hdr = encodeEbtrHeader({
      version: '0.0.4',
      commit: 'dev',
      mode: 'full',
      redact: 'default',
      startedAt: formatTraceWallTimestamp(wallMs),
      epochWallMs: wallMs,
      epochPerfMs: 100,
      cameras: [],
    });
    fs.writeFileSync(path.join(traceDir, 'trace-0.ebtr'), hdr);
    fs.writeFileSync(path.join(traceDir, 'trace-0.strings.jsonl'), '{"id":1,"str":"ok"}\n', 'utf8');

    await rotatePreviousTraceRun({fsImpl: fs, traceDir, keepRuns: 3});
    assert.equal(fs.existsSync(path.join(traceDir, 'trace-0.ebtr')), false);
    assert.equal(fs.existsSync(path.join(traceDir, 'run-2026-12-02_08-30-00', 'trace-0.ebtr')), true);
    assert.equal(fs.existsSync(path.join(traceDir, 'run-2026-12-02_08-30-00', 'trace-0.strings.jsonl')), true);
    assert.equal(fs.existsSync(keepFile), true);

    // Same-second run gets -2 suffix.
    fs.writeFileSync(path.join(traceDir, 'trace-0.ebtr'), hdr);
    await rotatePreviousTraceRun({fsImpl: fs, traceDir, keepRuns: 3});
    assert.equal(fs.existsSync(path.join(traceDir, 'run-2026-12-02_08-30-00-2', 'trace-0.ebtr')), true);

    // Fallback to mtimeMs when only sidecar or truncated .ebtr exists, pruning oldest to keepRuns - 1 = 2 archives.
    const fallbackPath = path.join(traceDir, 'trace-0.ebtr');
    fs.writeFileSync(fallbackPath, 'truncated', 'utf8');
    const laterDate = new Date(2026, 11, 2, 9, 0, 0, 0);
    fs.utimesSync(fallbackPath, laterDate, laterDate);
    await rotatePreviousTraceRun({fsImpl: fs, traceDir, keepRuns: 3});

    const runsAfterPrune = fs
      .readdirSync(traceDir)
      .filter((n) => n.startsWith('run-'))
      .sort(compareArchivedRunNames);
    assert.deepEqual(runsAfterPrune, ['run-2026-12-02_08-30-00-2', 'run-2026-12-02_09-00-00']);

    // keepRuns = 1 removes root trace-* and all archived run-* directories while keeping unrelated files.
    fs.writeFileSync(path.join(traceDir, 'trace-1.ebtr'), hdr);
    await rotatePreviousTraceRun({fsImpl: fs, traceDir, keepRuns: 1});
    assert.deepEqual(
      fs.readdirSync(traceDir).filter((n) => n.startsWith('run-') || n.startsWith('trace-')),
      []
    );
    assert.equal(fs.existsSync(keepFile), true);
  });

  it('collects positive in-flight string IDs across flushing slabs, active slabs, and wrapped pre-wake rings', () => {
    // Verify: collectInFlightStringIds extracts ascending unique positive string IDs across HTTP_SERVER_REQ (corrId),
    // FSM_TRANSITION (v3), GO2RTC_STREAM_OBS (v3), FRIGATE_EVENT_STEP (queued v2, created v1), DEC_STDERR (v0), and
    // ENC_STDERR (v0) while ignoring non-string events, <= 0 IDs, and slots beyond active counts.
    const flushingSlab = createTraceSlab();
    writeSlabRecord(flushingSlab, 0, {eventId: TRACE_EVENTS.HTTP_SERVER_REQ, corrId: 12, v0: 2, v3: 200});
    writeSlabRecord(flushingSlab, 1, {eventId: TRACE_EVENTS.FSM_TRANSITION, corrId: 1, v0: 1, v1: 1, v2: 3, v3: 4});
    writeSlabRecord(flushingSlab, 2, {eventId: TRACE_EVENTS.DEC_FRAME_OUT, corrId: 99, v0: 88, v1: 77, v2: 66, v3: 55});
    // Slot 3 is beyond flushCount = 3 and must be ignored.
    writeSlabRecord(flushingSlab, 3, {eventId: TRACE_EVENTS.DEC_STDERR, v0: 999});
    flushingSlab.count = 3;
    flushingSlab.flushCount = 3;
    flushingSlab.flushing = true;

    const activeSlab = createTraceSlab();
    writeSlabRecord(activeSlab, 0, {eventId: TRACE_EVENTS.GO2RTC_STREAM_OBS, v3: 19});
    writeSlabRecord(activeSlab, 1, {eventId: TRACE_EVENTS.FRIGATE_EVENT_STEP, v0: 1, v1: 10, v2: 7});
    writeSlabRecord(activeSlab, 2, {eventId: TRACE_EVENTS.FRIGATE_EVENT_STEP, v0: 4, v1: 23, v2: 30});
    // Non-string FRIGATE_EVENT_STEP (v0 = 2 SNAP_WAIT_DONE, v0 = 5 FAILED) must not treat v1/v2 as string IDs.
    writeSlabRecord(activeSlab, 3, {eventId: TRACE_EVENTS.FRIGATE_EVENT_STEP, v0: 2, v1: 101, v2: 650});
    writeSlabRecord(activeSlab, 4, {eventId: TRACE_EVENTS.FRIGATE_EVENT_STEP, v0: 5, v1: 102, v2: 502});
    writeSlabRecord(activeSlab, 5, {eventId: TRACE_EVENTS.DEC_STDERR, v0: 31, v1: 3});
    writeSlabRecord(activeSlab, 6, {eventId: TRACE_EVENTS.ENC_STDERR, v0: 0, v1: 1});
    activeSlab.count = 7;

    // Wrapped 2048-slot circular preWakeRing with ENC_STDERR sid=45 at slot 2047 and duplicate sid=4 at slot 2.
    const preWakeRing = createTraceSlab();
    for (let s = 0; s < 2048; s++) {
      writeSlabRecord(preWakeRing, s, {eventId: TRACE_EVENTS.ENC_STDIN_WRITE, v0: s + 100});
    }
    writeSlabRecord(preWakeRing, 2, {eventId: TRACE_EVENTS.FSM_TRANSITION, v3: 4});
    writeSlabRecord(preWakeRing, 2047, {eventId: TRACE_EVENTS.ENC_STDERR, v0: 45, v1: 1});

    const liveIds = collectInFlightStringIds({
      slab: flushingSlab,
      slabs: [flushingSlab, activeSlab],
      preWakeRing,
      ringWritePos: 5,
      ringCount: 2048,
    });
    assert.deepEqual(liveIds, [4, 7, 12, 19, 23, 31, 45]);

    assert.deepEqual(collectInFlightStringIds({}), []);
  });
});
