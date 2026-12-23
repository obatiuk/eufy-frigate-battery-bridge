// Verify: Zero-GC .ebtr flight recorder binary format, adaptive pre-wake ring, rotation, sidecar, and I/O degradation.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for the zero-allocation binary .ebtr flight recorder engine (src/infra/trace/index.js).
 */
'use strict';

const {afterEach, describe, it, mock} = require('node:test');
const assert = require('node:assert/strict');
const diagnosticsChannel = require('node:diagnostics_channel');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const {TEST_TMP_DIR} = require('../../../helpers/test-env');
const {shutdownBridge, resetBridgeShutdownForTests} = require('../../../../src/app');
const {initLogger} = require('../../../../src/infra/logger');
const {
  TRACE_ENABLED,
  TRACE_EVENTS,
  TRACE_FLAGS,
  SCENE_TAGS,
  HTTP_TRACE_ROUTES,
  HTTP_CLIENT_TARGETS,
  FlightRecorder,
  createFlightRecorder,
  hashYuvFrame64,
  unpackRuntime1sRecord,
  unpackClockSyncRecord,
  startAutoTraceProbes,
  stopAutoTraceProbes,
  traceEmit,
  internTraceString,
  triggerTraceWindow,
  getTraceSummary,
  initTraceSession,
  closeTraceSession,
} = require('../../../../src/infra/trace');
const {FSM_KINDS, SESSION_STATES, SESSION_STATE_CODES} = require('../../../../src/domain/camera/states');
const traceTool = require('../../../../scripts/trace-tool');

const EXPECTED_MAGIC = Buffer.from('EBTR\x01\x00\x00\x00', 'utf8');
const RECORD_BYTE_LEN = 32;

/** @type {string[]} */
const createdDirs = [];

afterEach(async () => {
  mock.timers.reset();
  resetBridgeShutdownForTests();
  stopAutoTraceProbes();
  await closeTraceSession();
  initLogger('error');
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir) {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  }
});

/**
 * Creates a tracked temporary trace directory under TEST_TMP_DIR.
 *
 * @param {string} prefix - Directory name prefix.
 * @returns {string}
 */
function makeTmpTraceDir(prefix) {
  const dir = fs.mkdtempSync(path.join(TEST_TMP_DIR, prefix));
  createdDirs.push(dir);
  return dir;
}

/**
 * Parses a binary .ebtr segment file from disk and validates magic + 32-byte record alignment.
 *
 * @param {string} filePath - Path to trace-N.ebtr.
 * @returns {{
 *   header: Record<string, unknown>,
 *   records: Array<{
 *     monoMs: number,
 *     eventId: number,
 *     camId: number,
 *     flags: number,
 *     corrId: number,
 *     v0: number,
 *     v1: number,
 *     v2: number,
 *     v3: number,
 *   }>,
 * }}
 */
function parseEbtrFile(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.ok(buf.length >= 12, 'expected .ebtr file to include 8B magic + 4B header length');
  assert.deepEqual(buf.subarray(0, 8), EXPECTED_MAGIC);
  const headerLen = buf.readUInt32LE(8);
  const recordsOffset = 12 + headerLen;
  assert.ok(buf.length >= recordsOffset, 'expected .ebtr buffer to include full JSON header');
  const header = /** @type {Record<string, unknown>} */ (JSON.parse(buf.subarray(12, recordsOffset).toString('utf8')));
  const payloadBytes = buf.length - recordsOffset;
  assert.equal(payloadBytes % RECORD_BYTE_LEN, 0);

  const records = [];
  for (let off = recordsOffset; off < buf.length; off += RECORD_BYTE_LEN) {
    records.push({
      monoMs: buf.readDoubleLE(off),
      eventId: buf.readUInt16LE(off + 8),
      camId: buf.readUInt8(off + 10),
      flags: buf.readUInt8(off + 11),
      corrId: buf.readUInt32LE(off + 12),
      v0: buf.readInt32LE(off + 16),
      v1: buf.readInt32LE(off + 20),
      v2: buf.readInt32LE(off + 24),
      v3: buf.readInt32LE(off + 28),
    });
  }
  return {header, records};
}

describe('Binary .ebtr Flight Recorder Engine (src/infra/trace/index.js)', () => {
  it('acts as a safe zero-overhead no-op when BRIDGE_TRACE_DIR is unset and freezes trace enums', async () => {
    // Verify: disabled trace exports frozen enums, returns {ok: true, enabled: false}, and no-ops all session hooks.
    assert.equal(TRACE_ENABLED, false);
    assert.equal(Object.isFrozen(TRACE_EVENTS), true);
    assert.equal(Object.isFrozen(TRACE_FLAGS), true);
    assert.equal(Object.isFrozen(SCENE_TAGS), true);
    assert.equal(typeof SCENE_TAGS.RAW_LIVE, 'number');
    assert.equal(typeof SCENE_TAGS.LIVE_CARD, 'number');
    assert.equal(typeof SCENE_TAGS.SNAPSHOT_FALLBACK, 'number');
    assert.equal(typeof SCENE_TAGS.CARD_ASLEEP, 'number');
    assert.equal(typeof SCENE_TAGS.CARD_WAKING, 'number');
    assert.equal(typeof SCENE_TAGS.CARD_BUSY, 'number');
    assert.equal(typeof SCENE_TAGS.CARD_SUPPRESSED, 'number');

    const summary = getTraceSummary();
    assert.equal(Object.isFrozen(summary), true);
    assert.deepEqual(summary, {ok: true, enabled: false});

    traceEmit(TRACE_EVENTS.CLOCK_SYNC, {v0: 1, v1: 2}, 100);
    triggerTraceWindow(100, 5000);
    assert.equal(internTraceString('unrecorded'), 0);
    assert.equal(await initTraceSession([], {traceDir: ''}), null);
    await closeTraceSession();
    assert.deepEqual(getTraceSummary(), {ok: true, enabled: false});
  });

  it('round-trips EBTR\\x01 header and packed 32-byte records in full mode via session API', async () => {
    // Verify: EBTR\x01 magic, JSON header metadata, and 32B f64/u16/u8/u8/u32/i32x4 records round-trip bit-exactly.
    const traceDir = makeTmpTraceDir('ebtr-roundtrip-');
    const cams = [
      {getName: () => 'front_door', getMode: () => 'p2p'},
      {name: 'backyard_cam', mode: 'rtsp'},
    ];
    const rec = await initTraceSession(cams, {
      traceDir,
      mode: 'full',
      maxMb: 4,
      redact: 'default',
      version: '0.0.4',
      commit: 'deadc0de',
      autoProbes: false,
    });
    assert.equal(rec instanceof FlightRecorder, true);

    const strId = internTraceString('GrafanaAgent/0.40');
    assert.equal(strId, 1);

    const vec = new Int32Array([0, TRACE_FLAGS.KEYFRAME, 0xdeadbeef | 0, -2128831035, 142, 33333, SCENE_TAGS.RAW_LIVE]);
    traceEmit(TRACE_EVENTS.DEC_FRAME_OUT, vec, 1234.5);
    traceEmit(
      TRACE_EVENTS.HTTP_SERVER_REQ,
      {
        camId: 255,
        flags: TRACE_FLAGS.OK,
        corrId: strId,
        v0: 2,
        v1: 4850,
        v2: -64,
        v3: 200,
      },
      1250.25
    );

    const liveSummary = getTraceSummary(1250.25);
    assert.equal(liveSummary.enabled, true);
    assert.equal(liveSummary.active, true);
    assert.equal(liveSummary.mode, 'full');
    assert.equal(liveSummary.redact, 'default');
    assert.equal(liveSummary.dir, traceDir);
    assert.equal(liveSummary.active_error, null);
    assert.equal(liveSummary.window_active, true);

    await closeTraceSession();

    const ebtrPath = path.join(traceDir, 'trace-0.ebtr');
    const {header, records} = parseEbtrFile(ebtrPath);
    assert.equal(header.version, '0.0.4');
    assert.equal(header.commit, 'deadc0de');
    assert.equal(header.mode, 'full');
    assert.equal(header.redact, 'default');
    assert.equal(typeof header.epochWallMs, 'number');
    assert.equal(typeof header.epochPerfMs, 'number');
    assert.deepEqual(header.cameras, [
      {id: 0, name: 'front_door', mode: 'p2p'},
      {id: 1, name: 'backyard_cam', mode: 'rtsp'},
    ]);

    assert.equal(records.length, 2);
    assert.deepEqual(records[0], {
      monoMs: 1234.5,
      eventId: TRACE_EVENTS.DEC_FRAME_OUT,
      camId: 0,
      flags: TRACE_FLAGS.KEYFRAME,
      corrId: 0xdeadbeef,
      v0: -2128831035,
      v1: 142,
      v2: 33333,
      v3: SCENE_TAGS.RAW_LIVE,
    });
    assert.deepEqual(records[1], {
      monoMs: 1250.25,
      eventId: TRACE_EVENTS.HTTP_SERVER_REQ,
      camId: 255,
      flags: TRACE_FLAGS.OK,
      corrId: 1,
      v0: 2,
      v1: 4850,
      v2: -64,
      v3: 200,
    });
  });

  it('buffers idle events in a 2048-record circular ring in adaptive mode and flushes on triggerWindow', async () => {
    // Verify: adaptive mode keeps idle high-rate events in memory, writes always-recorded events immediately,
    // and flushes the latest 2048 pre-wake records chronologically when triggerWindow opens a hold window.
    const traceDir = makeTmpTraceDir('ebtr-adaptive-');
    const rec = createFlightRecorder({
      traceDir,
      mode: 'adaptive',
      maxMb: 8,
      redact: 'default',
    });
    await rec.open();

    const vec = new Int32Array([0, 0, 0, 0, 0, 0, 0]);
    for (let i = 0; i < 2100; i++) {
      vec[3] = i;
      rec.emit(TRACE_EVENTS.ENC_STDIN_WRITE, vec, 100 + i);
    }
    rec.emit(TRACE_EVENTS.V8_GC, {camId: 255, v0: 9500, v1: 1, v2: 32000}, 2300);

    await rec.flush();
    const beforeTrigger = parseEbtrFile(path.join(traceDir, 'trace-0.ebtr'));
    assert.equal(beforeTrigger.records.length, 1);
    assert.equal(beforeTrigger.records[0].eventId, TRACE_EVENTS.V8_GC);
    assert.equal(rec.getSummary(2400).window_active, false);

    rec.triggerWindow(3000, 1000);
    assert.equal(rec.getSummary(3500).window_active, true);

    rec.emit(TRACE_EVENTS.ENC_STDIN_WRITE, {camId: 0, v0: 9001}, 3500);
    rec.emit(TRACE_EVENTS.ENC_STDIN_WRITE, {camId: 0, v0: 9002}, 4500);
    assert.equal(rec.getSummary(4500).window_active, false);

    await rec.close();

    const afterClose = parseEbtrFile(path.join(traceDir, 'trace-0.ebtr'));
    assert.equal(afterClose.records.length, 1 + 2048 + 1);
    assert.equal(afterClose.records[0].eventId, TRACE_EVENTS.V8_GC);
    assert.equal(afterClose.records[1].v0, 52);
    assert.equal(afterClose.records[1].monoMs, 152);
    assert.equal(afterClose.records[2048].v0, 2099);
    assert.equal(afterClose.records[2048].monoMs, 2199);
    assert.equal(afterClose.records[2049].v0, 9001);
  });

  it('rotates trace-0.ebtr .. trace-3.ebtr within per-segment budget and wraps cleanly back to trace-0', async () => {
    // Verify: 4-segment rotation caps each trace-N.ebtr at maxMb / 4 and wraps segment 4 back to trace-0.ebtr.
    const traceDir = makeTmpTraceDir('ebtr-rotate-');
    const maxMb = 4;
    const maxPerSegment = (maxMb * 1024 * 1024) / 4;
    const rec = createFlightRecorder({
      traceDir,
      mode: 'full',
      maxMb,
      redact: 'default',
    });
    await rec.open();

    const vec = new Int32Array([1, 0, 7, 0, 0, 0, 0]);
    // 15 full 64 KB slabs (983,040 B) + header fit in 1 MB; slab 16 rotates.
    // Writing 66 slabs fills segments 0, 1, 2, 3 (15 slabs each = 60 slabs) and writes 6 slabs into wrapped trace-0.
    for (let slabIdx = 0; slabIdx < 66; slabIdx++) {
      vec[3] = slabIdx;
      for (let r = 0; r < 2048; r++) {
        vec[4] = r;
        rec.emit(TRACE_EVENTS.DEC_FRAME_OUT, vec, slabIdx * 1000 + r * 0.25);
      }
      await rec.flush();
    }

    const summary = rec.getSummary();
    assert.equal(summary.rotations, 4);
    assert.equal(summary.records_written, 66 * 2048);
    await rec.close();

    const files = fs
      .readdirSync(traceDir)
      .filter((f) => f.endsWith('.ebtr'))
      .sort();
    assert.deepEqual(files, ['trace-0.ebtr', 'trace-1.ebtr', 'trace-2.ebtr', 'trace-3.ebtr']);
    for (const file of files) {
      const size = fs.statSync(path.join(traceDir, file)).size;
      assert.ok(size <= maxPerSegment, file + ' exceeded per-segment byte cap: ' + size);
    }

    const wrappedSeg0 = parseEbtrFile(path.join(traceDir, 'trace-0.ebtr'));
    assert.equal(wrappedSeg0.records.length, 6 * 2048);
    assert.equal(wrappedSeg0.records[0].v0, 60);
  });

  it(
    'enforces the 512-entry .strings.jsonl cap with Zero-PII URL/IP/serial scrubbing ' +
      'and omits sidecars under strict redact',
    async () => {
      // Verify: default redact scrubs URLs, IPs, and T8* serials across .strings.jsonl and .ebtr headers while capping
      // .strings.jsonl at 512 entries with local ts; strict redact suppresses sidecars and anonymizes cameras.
      const defaultDir = makeTmpTraceDir('ebtr-strings-default-');
      const recDefault = createFlightRecorder({
        traceDir: defaultDir,
        mode: 'full',
        maxMb: 4,
        redact: 'default',
        cameras: [
          {name: 'nursery_cam', mode: 'rtsp'},
          {name: 'T8161T0000000001', mode: 'p2p'},
        ],
      });
      await recDefault.open();

      const secretId = recDefault.internString('rtsp://viewer:top_secret_pw@192.0.2.10:554/live0');
      assert.equal(secretId, 1);
      assert.equal(recDefault.internString('rtsp://viewer:top_secret_pw@192.0.2.10:554/live0'), 1);

      for (let i = 2; i <= 512; i++) {
        assert.equal(recDefault.internString('agent-' + i), i);
      }
      assert.equal(recDefault.internString('overflow-513'), 0);
      assert.equal(recDefault.internString('agent-256'), 256);
      recDefault.emit(TRACE_EVENTS.CLOCK_SYNC, {v0: 1}, 400);
      await recDefault.close();

      const defaultParsed = parseEbtrFile(path.join(defaultDir, 'trace-0.ebtr'));
      assert.deepEqual(defaultParsed.header.cameras, [
        {id: 0, name: 'nursery_cam', mode: 'rtsp'},
        {id: 1, name: '<serial>', mode: 'p2p'},
      ]);

      const sidecarPath = path.join(defaultDir, 'trace-0.strings.jsonl');
      const rawSidecar = fs.readFileSync(sidecarPath, 'utf8');
      assert.equal(rawSidecar.includes('top_secret_pw'), false);
      assert.equal(rawSidecar.includes('192.0.2.10'), false);
      assert.equal(rawSidecar.includes('rtsp://<redacted>'), true);
      const lines = rawSidecar.trim().split('\n');
      assert.equal(lines.length, 512);
      const firstEntry = JSON.parse(lines[0]);
      assert.equal(firstEntry.id, 1);
      assert.equal(firstEntry.str, 'rtsp://<redacted>');
      assert.match(String(firstEntry.ts), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);

      const strictDir = makeTmpTraceDir('ebtr-strings-strict-');
      const recStrict = createFlightRecorder({
        traceDir: strictDir,
        mode: 'full',
        maxMb: 4,
        redact: 'strict',
        cameras: [{name: 'nursery_cam', mode: 'rtsp'}],
      });
      await recStrict.open();
      assert.equal(recStrict.internString('Mozilla/5.0'), 0);
      recStrict.emit(TRACE_EVENTS.CLOCK_SYNC, {v0: 1}, 500);
      await recStrict.close();

      assert.equal(fs.existsSync(path.join(strictDir, 'trace-0.strings.jsonl')), false);
      const strictParsed = parseEbtrFile(path.join(strictDir, 'trace-0.ebtr'));
      assert.deepEqual(strictParsed.header.cameras, [{id: 0, name: 'cam_0', mode: 'rtsp'}]);
    }
  );

  it('logs one [WARN], latches active_error, and disables disk writes without throwing on I/O errors', async () => {
    // Verify: unwritable traceDir and mid-run ENOSPC write failures log one [WARN] and degrade cleanly.
    const baseDir = makeTmpTraceDir('ebtr-io-err-');
    const blockerFile = path.join(baseDir, 'not-a-directory');
    fs.writeFileSync(blockerFile, 'x', 'utf8');

    /** @type {string[]} */
    const capturedLogs = [];
    const origConsoleLog = console.log;
    initLogger('warn');
    console.log = (/** @type {unknown} */ line) => {
      capturedLogs.push(String(line));
    };

    try {
      const rec = createFlightRecorder({
        traceDir: path.join(blockerFile, 'traces'),
        mode: 'full',
        maxMb: 4,
        redact: 'default',
      });
      await assert.doesNotReject(() => rec.open());
      rec.emit(TRACE_EVENTS.CLOCK_SYNC, {v0: 1}, 100);
      rec.emit(TRACE_EVENTS.CLOCK_SYNC, {v0: 2}, 200);
      await assert.doesNotReject(() => rec.flush());
      await assert.doesNotReject(() => rec.close());

      const summary = rec.getSummary();
      assert.equal(summary.active, false);
      assert.equal(typeof summary.active_error, 'string');
      assert.ok(summary.active_error && summary.active_error.length > 0);
      assert.equal(summary.dropped_records, 2);

      const warnLines = capturedLogs.filter((l) => l.includes('[WARN ]'));
      assert.equal(warnLines.length, 1);

      capturedLogs.length = 0;
      const enospcDir = makeTmpTraceDir('ebtr-enospc-');
      /** @type {typeof fs} */
      const failingWriteFs = {
        ...fs,
        write: /** @type {typeof fs.write} */ (
          (/** @type {unknown[]} */ ...args) => {
            const cb = /** @type {(err: Error) => void} */ (args[args.length - 1]);
            const err = Object.assign(new Error('no space left on device'), {code: 'ENOSPC'});
            process.nextTick(() => cb(err));
          }
        ),
      };
      const recEnospc = createFlightRecorder({
        traceDir: enospcDir,
        mode: 'full',
        maxMb: 4,
        redact: 'default',
        fsImpl: failingWriteFs,
      });
      await assert.doesNotReject(() => recEnospc.open());
      recEnospc.emit(TRACE_EVENTS.CLOCK_SYNC, {v0: 10}, 300);
      await assert.doesNotReject(() => recEnospc.close());

      const enospcSummary = recEnospc.getSummary();
      assert.equal(enospcSummary.active, false);
      assert.match(String(enospcSummary.active_error), /ENOSPC/);
      assert.equal(capturedLogs.filter((l) => l.includes('[WARN ]')).length, 1);
    } finally {
      console.log = origConsoleLog;
    }
  });

  it('computes deterministic 64-sample FNV-1a i32 hash and meanY in hashYuvFrame64 without touching chroma', () => {
    // Verify: hashYuvFrame64 writes deterministic [hash32, meanY] into outPair using only [0..lumaBytes).
    const lumaBytes = 1280 * 720;
    const frameSize = (lumaBytes * 3) / 2;
    const frameA = Buffer.alloc(frameSize, 200);
    const frameB = Buffer.alloc(frameSize, 200);
    // Mutate UV chroma plane in frameB; luma [0..lumaBytes) remains identical.
    frameB.fill(42, lumaBytes);

    const outA = new Int32Array(2);
    const outB = new Int32Array(2);
    const retA = hashYuvFrame64(frameA, lumaBytes, outA);
    const retB = hashYuvFrame64(frameB, lumaBytes, outB);
    assert.equal(retA, outA);
    assert.equal(retB, outB);
    assert.equal(outA[0], outB[0]);
    assert.equal(outA[1], 200);
    assert.equal(outB[1], 200);

    // Mutate byte 0 (sampled at s = 0) and confirm hash changes.
    frameB[0] = 16;
    hashYuvFrame64(frameB, lumaBytes, outB);
    assert.notEqual(outA[0], outB[0]);

    // Check bounds: all-zero luma -> meanY 0, all-255 luma -> meanY 255, 0 lumaBytes -> [0, 0].
    const zeros = Buffer.alloc(256, 0);
    const maxes = Buffer.alloc(256, 255);
    assert.equal(hashYuvFrame64(zeros, 256, outA)[1], 0);
    assert.equal(hashYuvFrame64(maxes, 256, outA)[1], 255);
    assert.deepEqual([...hashYuvFrame64(zeros, 0, outA)], [0, 0]);
  });

  it('attaches zero diagnostics_channel listeners, timers, or /proc/stat buffers when disabled', () => {
    // Verify: disabled trace attaches 0 diagnostics_channel subscribers and refuses probe activation without a session.
    assert.equal(Object.isFrozen(HTTP_TRACE_ROUTES), true);
    assert.equal(Object.isFrozen(HTTP_CLIENT_TARGETS), true);

    const channels = [
      'http.server.request.start',
      'undici:request:create',
      'undici:request:headers',
      'undici:request:trailers',
      'undici:request:error',
    ];
    for (const ch of channels) {
      assert.equal(diagnosticsChannel.channel(ch).hasSubscribers, false, ch + ' must have 0 subscribers when disabled');
    }

    let fsCalls = 0;
    /** @type {typeof fs} */
    const spyFs = {
      ...fs,
      open: /** @type {typeof fs.open} */ (
        (/** @type {unknown[]} */ ...args) => {
          fsCalls += 1;
          const cb = /** @type {(err: Error) => void} */ (args[args.length - 1]);
          cb(new Error('unexpected open when disabled'));
        }
      ),
    };
    assert.equal(startAutoTraceProbes({fsImpl: spyFs}), false);
    assert.equal(fsCalls, 0);
    for (const ch of channels) {
      assert.equal(diagnosticsChannel.channel(ch).hasSubscribers, false);
    }
  });

  it(
    'records HTTP server, Undici client, and V8 GC probes, opens trace windows on slow stalls, ' +
      'and detaches all subscribers on closeTraceSession',
    async () => {
      // Verify: diagnostics_channel HTTP server/Undici probes and PerformanceObserver('gc') emit packed records,
      // trigger adaptive windows on >=50ms HTTP or >=20ms GC stalls, and unsubscribe cleanly on closeTraceSession.
      const traceDir = makeTmpTraceDir('ebtr-probes-http-gc-');
      let fakePerfNow = 1000;
      let fakeHeapUsed = 32 * 1024 * 1024;
      /** @type {((list: { getEntries: () => Array<Record<string, unknown>> }) => void)|null} */
      let gcCallback = null;
      let gcDisconnected = false;

      class FakePerformanceObserver {
        /**
         * @param {(list: { getEntries: () => Array<Record<string, unknown>> }) => void} cb - Observer callback.
         */
        constructor(cb) {
          gcCallback = cb;
        }
        observe() {}
        disconnect() {
          gcDisconnected = true;
        }
      }

      await initTraceSession([], {
        traceDir,
        mode: 'adaptive',
        maxMb: 4,
        redact: 'default',
        probeOpts: {
          nowPerf: () => fakePerfNow,
          memoryUsage: () => ({
            rss: 120 * 1024 * 1024,
            heapTotal: 64 * 1024 * 1024,
            heapUsed: fakeHeapUsed,
            external: 0,
            arrayBuffers: 0,
          }),
          PerformanceObserverImpl: /** @type {unknown} */ (FakePerformanceObserver),
          procStatPath: path.join(traceDir, 'missing-proc-stat'),
        },
      });

      const channels = [
        'http.server.request.start',
        'undici:request:create',
        'undici:request:headers',
        'undici:request:trailers',
        'undici:request:error',
      ];
      for (const ch of channels) {
        assert.equal(diagnosticsChannel.channel(ch).hasSubscribers, true, ch + ' must subscribe when enabled');
      }

      // Queue one pre-wake idle event in adaptive ring before any stall opens the window.
      traceEmit(TRACE_EVENTS.ENC_STDIN_WRITE, {camId: 0, v0: 777}, 1005);
      const idleSummary = getTraceSummary(1005);
      assert.equal(idleSummary.enabled, true);
      assert.equal(idleSummary.window_active, false);

      // 1. Fast HTTP server request (< 50_000 us): recorded directly without opening adaptive window.
      const fastRes = Object.assign(new EventEmitter(), {statusCode: 200, writableFinished: true});
      fakePerfNow = 1010;
      fakeHeapUsed = 32 * 1024 * 1024;
      diagnosticsChannel.channel('http.server.request.start').publish({
        request: {url: '/api/trace/summary', headers: {'user-agent': 'GrafanaAlloy/1.4'}},
        response: fastRes,
      });
      fakePerfNow = 1022.5;
      fakeHeapUsed = 32 * 1024 * 1024 + 48 * 1024;
      fastRes.emit('finish');
      const fastSummary = getTraceSummary(1022.5);
      assert.equal(fastSummary.enabled, true);
      assert.equal(fastSummary.window_active, false);

      // 2. Slow HTTP server request (>= 50_000 us): flushes pre-wake ring chronologically and opens window.
      const slowRes = Object.assign(new EventEmitter(), {statusCode: 200, writableFinished: true});
      fakePerfNow = 1100;
      fakeHeapUsed = 33 * 1024 * 1024;
      diagnosticsChannel.channel('http.server.request.start').publish({
        request: {url: '/api/status?full=1', headers: {'user-agent': 'GrafanaAlloy/1.4'}},
        response: slowRes,
      });
      fakePerfNow = 1155;
      fakeHeapUsed = 33 * 1024 * 1024 - 16 * 1024;
      slowRes.emit('finish');
      const slowSummary = getTraceSummary(1155);
      assert.equal(slowSummary.enabled, true);
      assert.equal(slowSummary.window_active, true);

      // 3. Overlapping Undici outbound client requests (go2rtc 200, frigate error -1, ha 204).
      const go2rtcReq = {origin: 'http://frigate:1984', method: 'GET', path: '/api/streams'};
      const frigateReq = {origin: 'http://frigate:5000', method: 'POST', path: '/api/events/cam/person/create'};
      const haReq = {origin: 'http://192.0.2.10:8123', method: 'POST', path: '/api/webhook/eufy_alert'};

      fakePerfNow = 1200;
      diagnosticsChannel.channel('undici:request:create').publish({request: go2rtcReq});
      fakePerfNow = 1202;
      diagnosticsChannel.channel('undici:request:create').publish({request: frigateReq});
      diagnosticsChannel.channel('undici:request:headers').publish({request: go2rtcReq, response: {statusCode: 200}});
      fakePerfNow = 1215;
      diagnosticsChannel.channel('undici:request:trailers').publish({request: go2rtcReq, trailers: []});
      fakePerfNow = 1230;
      diagnosticsChannel.channel('undici:request:error').publish({request: frigateReq, error: new Error('ECONNRESET')});

      fakePerfNow = 1240;
      diagnosticsChannel.channel('undici:request:create').publish({request: haReq});
      diagnosticsChannel.channel('undici:request:headers').publish({request: haReq, response: {statusCode: 204}});
      fakePerfNow = 1248;
      diagnosticsChannel.channel('undici:request:trailers').publish({request: haReq, trailers: []});

      await closeTraceSession();
      assert.equal(gcDisconnected, true);
      for (const ch of channels) {
        assert.equal(diagnosticsChannel.channel(ch).hasSubscribers, false, ch + ' must unsubscribe on close');
      }

      const {records} = parseEbtrFile(path.join(traceDir, 'trace-0.ebtr'));
      const sidecarLines = fs
        .readFileSync(path.join(traceDir, 'trace-0.strings.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(sidecarLines.length, 1);
      assert.equal(sidecarLines[0].str, 'GrafanaAlloy/1.4');

      // Fast HTTP_SERVER_REQ (1022.5), flushed pre-wake ENC_STDIN_WRITE (1005), then slow HTTP_SERVER_REQ (1155).
      assert.equal(records[0].eventId, TRACE_EVENTS.HTTP_SERVER_REQ);
      assert.equal(records[0].corrId, sidecarLines[0].id);
      assert.equal(records[0].v0, HTTP_TRACE_ROUTES.TRACE_SUMMARY);
      assert.equal(records[0].v1, 12500);
      assert.equal(records[0].v2, 48);
      assert.equal(records[0].v3, 200);
      assert.equal(records[0].flags, TRACE_FLAGS.OK);

      assert.equal(records[1].eventId, TRACE_EVENTS.ENC_STDIN_WRITE);
      assert.equal(records[1].v0, 777);

      assert.equal(records[2].eventId, TRACE_EVENTS.HTTP_SERVER_REQ);
      assert.equal(records[2].v0, HTTP_TRACE_ROUTES.STATUS);
      assert.equal(records[2].v1, 55000);
      assert.equal(records[2].v2, -16);
      assert.equal(records[2].v3, 200);
      assert.equal(records[2].flags, TRACE_FLAGS.OK | TRACE_FLAGS.ANOMALY);

      const clientRecs = records.filter((r) => r.eventId === TRACE_EVENTS.HTTP_CLIENT_REQ);
      assert.equal(clientRecs.length, 3);
      assert.deepEqual(
        clientRecs.map((r) => ({target: r.v0, durUs: r.v1, status: r.v2, inFlight: r.v3, flags: r.flags})),
        [
          {target: HTTP_CLIENT_TARGETS.GO2RTC, durUs: 15000, status: 200, inFlight: 2, flags: TRACE_FLAGS.OK},
          {target: HTTP_CLIENT_TARGETS.FRIGATE, durUs: 28000, status: -1, inFlight: 1, flags: TRACE_FLAGS.NONE},
          {target: HTTP_CLIENT_TARGETS.HA, durUs: 8000, status: 204, inFlight: 1, flags: TRACE_FLAGS.OK},
        ]
      );

      // 4. Verify >= 20_000 us V8_GC pause triggers adaptive window in a fresh session.
      const gcDir = makeTmpTraceDir('ebtr-probes-gc-stall-');
      gcCallback = null;
      await initTraceSession([], {
        traceDir: gcDir,
        mode: 'adaptive',
        maxMb: 4,
        redact: 'default',
        probeOpts: {
          nowPerf: () => fakePerfNow,
          memoryUsage: () => ({
            rss: 100 * 1024 * 1024,
            heapTotal: 64 * 1024 * 1024,
            heapUsed: 40 * 1024 * 1024,
            external: 0,
            arrayBuffers: 0,
          }),
          PerformanceObserverImpl: /** @type {unknown} */ (FakePerformanceObserver),
          procStatPath: path.join(gcDir, 'missing-proc-stat'),
        },
      });
      assert.ok(gcCallback, 'expected PerformanceObserver callback to be registered');
      traceEmit(TRACE_EVENTS.DEC_FRAME_OUT, {camId: 0, v0: 42}, 2000);
      fakePerfNow = 2050;
      const invokeGc = /** @type {(list: { getEntries: () => Array<Record<string, unknown>> }) => void} */ (gcCallback);
      invokeGc({
        getEntries: () => [{duration: 24.5, startTime: 2025.5, detail: {kind: 4, flags: 8}}],
      });
      const gcSummary = getTraceSummary(2050);
      assert.equal(gcSummary.enabled, true);
      assert.equal(gcSummary.window_active, true);
      await closeTraceSession();

      const gcParsed = parseEbtrFile(path.join(gcDir, 'trace-0.ebtr'));
      assert.equal(gcParsed.records.length, 2);
      assert.equal(gcParsed.records[0].eventId, TRACE_EVENTS.DEC_FRAME_OUT);
      assert.equal(gcParsed.records[1].eventId, TRACE_EVENTS.V8_GC);
      assert.equal(gcParsed.records[1].v0, 24500);
      assert.equal(gcParsed.records[1].v1, 4);
      assert.equal(gcParsed.records[1].v2, 40 * 1024);
      assert.equal(gcParsed.records[1].flags, TRACE_FLAGS.ANOMALY);
    }
  );

  it(
    'samples 1s RUNTIME_1S via one reusable 512 B /proc/stat buffer (with -1 fallback) ' + 'and 10s CLOCK_SYNC',
    async () => {
      // Verify: 1s ManagedTimer reuses one 512 B Buffer for /proc/stat busy %, falls back to -1 when absent,
      // and emits CLOCK_SYNC low/high i32 Date.now() pairs every 10s.
      mock.timers.enable({apis: ['setInterval', 'setTimeout']});
      const traceDir = makeTmpTraceDir('ebtr-runtime-1s-');
      const fakeProcStatPath = '/virtual/proc/stat';
      let procStatSampleIdx = 0;
      const procStatSamples = [
        'cpu  1000 0 500 8400 100 0 0 0 0 0\ncpu0 1000 0 500 8400 100 0 0 0 0 0\n',
        'cpu  1030 0 510 8450 110 0 0 0 0 0\ncpu0 1030 0 510 8450 110 0 0 0 0 0\n',
      ];
      /** @type {Buffer[]} */
      const readBuffers = [];

      /** @type {typeof fs} */
      const procStatFs = {
        ...fs,
        open: /** @type {typeof fs.open} */ (
          (/** @type {unknown[]} */ ...args) => {
            if (args[0] === fakeProcStatPath) {
              const cb = /** @type {(err: Error|null, fd: number) => void} */ (args[args.length - 1]);
              cb(null, 9999);
              return;
            }
            return /** @type {(...a: unknown[]) => unknown} */ (fs.open)(...args);
          }
        ),
        read: /** @type {typeof fs.read} */ (
          (/** @type {unknown[]} */ ...args) => {
            if (args[0] === 9999) {
              const targetBuf = /** @type {Buffer} */ (args[1]);
              const length = /** @type {number} */ (args[3]);
              const cb = /** @type {(err: Error|null, bytesRead: number, buffer: Buffer) => void} */ (
                args[args.length - 1]
              );
              readBuffers.push(targetBuf);
              const text = procStatSamples[Math.min(procStatSampleIdx, procStatSamples.length - 1)];
              procStatSampleIdx += 1;
              const written = targetBuf.write(text.slice(0, length), 0, 'utf8');
              // Advance subsequent samples by +75 busy / +100 total (75% busy) after sample 1 (40% busy).
              if (procStatSampleIdx >= 2) {
                const step = procStatSampleIdx - 1;
                procStatSamples[1] =
                  'cpu  ' +
                  (1030 + step * 60) +
                  ' 0 ' +
                  (510 + step * 15) +
                  ' ' +
                  (8450 + step * 25) +
                  ' 110 0 0 0 0 0\n';
              }
              cb(null, written, targetBuf);
              return;
            }
            return /** @type {(...a: unknown[]) => unknown} */ (fs.read)(...args);
          }
        ),
        close: /** @type {typeof fs.close} */ (
          (/** @type {unknown[]} */ ...args) => {
            if (args[0] === 9999) {
              const cb = /** @type {((err: Error|null) => void)|undefined} */ (args[args.length - 1]);
              if (typeof cb === 'function') cb(null);
              return;
            }
            return /** @type {(...a: unknown[]) => unknown} */ (fs.close)(...args);
          }
        ),
      };

      let userCpuUs = 100_000;
      let sysCpuUs = 50_000;
      let involSwitches = 10;
      let fakePerfNow = 5000;
      let fakeWallNow = 1796184255123;

      const fakeHistogram = {
        count: 10,
        max: 54_000_000,
        percentile: () => 14_200_000,
        enable() {},
        disable() {},
        reset() {},
      };

      await initTraceSession([], {
        traceDir,
        mode: 'adaptive',
        maxMb: 4,
        redact: 'default',
        probeOpts: {
          fsImpl: procStatFs,
          procStatPath: fakeProcStatPath,
          nowPerf: () => fakePerfNow,
          nowWall: () => fakeWallNow,
          loopHistogram: fakeHistogram,
          resourceUsage: () =>
            /** @type {NodeJS.ResourceUsage} */ ({
              userCPUTime: userCpuUs,
              systemCPUTime: sysCpuUs,
              involuntaryContextSwitches: involSwitches,
              maxRSS: 140_000,
              sharedMemorySize: 0,
              unsharedDataSize: 0,
              unsharedStackSize: 0,
              minorPageFault: 0,
              majorPageFault: 0,
              swappedOut: 0,
              fsRead: 0,
              fsWrite: 0,
              ipcSent: 0,
              ipcReceived: 0,
              signalsCount: 0,
              voluntaryContextSwitches: 0,
            }),
          memoryUsage: () => ({
            rss: 140_000 * 1024,
            heapTotal: 64_000 * 1024,
            heapUsed: 45_678 * 1024,
            external: 0,
            arrayBuffers: 0,
          }),
        },
      });

      for (let sec = 1; sec <= 10; sec++) {
        userCpuUs += 25_400;
        sysCpuUs += 8_300;
        involSwitches += 3;
        fakePerfNow += 1000;
        fakeWallNow += 1000;
        mock.timers.tick(1000);
      }

      await closeTraceSession();

      // Baseline + 10 ticks = 11 reads, all into the exact same 512 B Buffer instance.
      assert.equal(readBuffers.length, 11);
      assert.equal(readBuffers[0].byteLength, 512);
      for (const buf of readBuffers) {
        assert.equal(buf, readBuffers[0], 'must reuse the exact same 512 B /proc/stat Buffer');
      }

      const {records} = parseEbtrFile(path.join(traceDir, 'trace-0.ebtr'));
      const runtimeRecs = records.filter((r) => r.eventId === TRACE_EVENTS.RUNTIME_1S);
      const clockRecs = records.filter((r) => r.eventId === TRACE_EVENTS.CLOCK_SYNC);
      assert.equal(runtimeRecs.length, 10);
      assert.equal(clockRecs.length, 1);

      const firstRuntime = unpackRuntime1sRecord(runtimeRecs[0]);
      assert.deepEqual(firstRuntime, {
        loopP99Us: 14_200,
        loopMaxUs: 54_000,
        userCpuDeltaUs: 25_400,
        sysCpuDeltaUs: 8_300,
        involCtxSwitches: 3,
        heapUsedKb: 45_678,
        rssKb: 140_000,
        hostCpuBusyPct: 40,
      });
      assert.equal(runtimeRecs[0].flags, TRACE_FLAGS.ANOMALY);
      assert.equal(unpackRuntime1sRecord(runtimeRecs[1]).hostCpuBusyPct, 75);
      assert.equal(unpackClockSyncRecord(clockRecs[0]), 1796184265123);

      // Verify fallback to -1 when /proc/stat does not exist.
      const fallbackDir = makeTmpTraceDir('ebtr-runtime-no-proc-');
      await initTraceSession([], {
        traceDir: fallbackDir,
        mode: 'full',
        maxMb: 4,
        redact: 'default',
        probeOpts: {
          procStatPath: path.join(fallbackDir, 'nonexistent-proc-stat'),
          loopHistogram: fakeHistogram,
        },
      });
      mock.timers.tick(1000);
      const fbSummary = getTraceSummary();
      assert.equal(fbSummary.enabled, true);
      assert.equal(fbSummary.active, true);
      assert.equal(fbSummary.active_error, null);
      await closeTraceSession();

      const fallbackParsed = parseEbtrFile(path.join(fallbackDir, 'trace-0.ebtr'));
      const fallbackRuntime = fallbackParsed.records.find((r) => r.eventId === TRACE_EVENTS.RUNTIME_1S);
      assert.ok(fallbackRuntime);
      assert.equal(unpackRuntime1sRecord(fallbackRuntime).hostCpuBusyPct, -1);
    }
  );

  it('flushes active in-memory trace slabs and detaches probes during shutdownBridge()', async (t) => {
    // Verify: shutdownBridge(cams, 0) awaits closeTraceSession() so un-flushed slab records land on disk before exit.
    const traceDir = makeTmpTraceDir('ebtr-shutdown-flush-');
    /** @type {Array<string|number|null|undefined>} */
    const exitCodes = [];
    t.mock.method(process, 'exit', (/** @type {string|number|null|undefined} */ code) => {
      exitCodes.push(code);
      return /** @type {never} */ (undefined);
    });

    await initTraceSession([{name: 'porch_cam', mode: 'p2p'}], {
      traceDir,
      mode: 'full',
      maxMb: 4,
      redact: 'default',
    });
    internTraceString('shutdown-sidecar-entry');
    traceEmit(TRACE_EVENTS.FSM_TRANSITION, {camId: 0, v0: 1, v1: 2, v2: 3}, 9876.5);

    // Before shutdown, < 2048 records stay buffered in the active slab in RAM.
    const ebtrPath = path.join(traceDir, 'trace-0.ebtr');
    assert.equal(parseEbtrFile(ebtrPath).records.length, 0);

    await shutdownBridge([], 0);

    assert.deepEqual(exitCodes, [0]);
    assert.deepEqual(getTraceSummary(), {ok: true, enabled: false});
    assert.equal(diagnosticsChannel.channel('http.server.request.start').hasSubscribers, false);
    const flushed = parseEbtrFile(ebtrPath);
    const fsmRecords = flushed.records.filter((r) => r.eventId === TRACE_EVENTS.FSM_TRANSITION);
    assert.equal(fsmRecords.length, 1);
    assert.equal(fsmRecords[0].monoMs, 9876.5);
  });

  it(
    'rotates previous trace runs into timestamped run-YYYY-MM-DD_HH-MM-SS folders on startup, ' +
      'prunes to keepRuns, and stamps startedAt / sidecar ts',
    async () => {
      // Verify: restarting FlightRecorder on an existing traceDir archives prior trace-*.ebtr and .strings.jsonl into
      // run-<YYYY-MM-DD_HH-MM-SS> (with -2 suffix on same-second restarts), prunes oldest run-* dirs so at most
      // keepRuns - 1 archives + 1 active run remain, leaves unrelated files untouched, and stamps startedAt / ts.
      const traceDir = makeTmpTraceDir('ebtr-run-rotation-');
      const unrelatedFile = path.join(traceDir, 'keep-me.json');
      fs.mkdirSync(traceDir, {recursive: true});
      fs.writeFileSync(unrelatedFile, '{"ok":true}\n', 'utf8');

      const baseWallMs = new Date(2026, 11, 2, 10, 15, 30, 250).getTime();
      const runWalls = [baseWallMs, baseWallMs + 400, baseWallMs + 60_000, baseWallMs + 120_000];

      for (let i = 0; i < runWalls.length; i++) {
        const rec = createFlightRecorder({
          traceDir,
          mode: 'full',
          maxMb: 4,
          keepRuns: 3,
          redact: 'default',
          epochWallMs: runWalls[i],
          epochPerfMs: 1000,
          cameras: [{name: 'cam_run_' + i, mode: 'p2p'}],
        });
        await rec.open();
        rec.internString('entry-run-' + i);
        rec.emit(TRACE_EVENTS.FSM_TRANSITION, {camId: 0, corrId: i + 1, v0: 1}, 1250);
        if (i === runWalls.length - 1) {
          const summary = rec.getSummary(1250);
          assert.equal(summary.keep_runs, 3);
          assert.equal(summary.started_at, '2026-12-02 10:17:30.250');
        }
        await rec.close();
      }

      assert.equal(fs.existsSync(unrelatedFile), true);

      const activeParsed = parseEbtrFile(path.join(traceDir, 'trace-0.ebtr'));
      assert.equal(activeParsed.header.startedAt, '2026-12-02 10:17:30.250');
      assert.equal(activeParsed.records[0].corrId, 4);
      const activeSidecar = JSON.parse(
        fs.readFileSync(path.join(traceDir, 'trace-0.strings.jsonl'), 'utf8').trim().split('\n')[0]
      );
      assert.equal(activeSidecar.str, 'entry-run-3');
      assert.match(String(activeSidecar.ts), /^2026-12-02 10:17:\d{2}\.\d{3}$/);

      const entries = fs
        .readdirSync(traceDir)
        .filter((name) => name.startsWith('run-'))
        .sort();
      assert.deepEqual(entries, ['run-2026-12-02_10-15-30-2', 'run-2026-12-02_10-16-30']);
      for (const dirName of entries) {
        assert.equal(fs.existsSync(path.join(traceDir, dirName, 'trace-0.ebtr')), true);
        assert.equal(fs.existsSync(path.join(traceDir, dirName, 'trace-0.strings.jsonl')), true);
      }
      const archivedRun2 = parseEbtrFile(path.join(traceDir, 'run-2026-12-02_10-15-30-2', 'trace-0.ebtr'));
      assert.equal(archivedRun2.records[0].corrId, 2);

      const recSingle = createFlightRecorder({
        traceDir,
        mode: 'full',
        maxMb: 4,
        keepRuns: 1,
        redact: 'default',
        epochWallMs: baseWallMs + 240_000,
        epochPerfMs: 500,
      });
      await recSingle.open();
      recSingle.emit(TRACE_EVENTS.CLOCK_SYNC, {v0: 1}, 600);
      await recSingle.close();

      const remainingRuns = fs.readdirSync(traceDir).filter((name) => name.startsWith('run-'));
      assert.deepEqual(remainingRuns, []);
      assert.equal(fs.existsSync(path.join(traceDir, 'trace-0.ebtr')), true);
      assert.equal(fs.existsSync(unrelatedFile), true);
    }
  );

  it(
    're-seeds in-flight string IDs into trace-next.strings.jsonl across full and adaptive (_preWakeRing) ' +
      'segment rotations with zero missing IDs or collisions',
    async () => {
      // Verify: rotating trace-0 -> trace-1 (and wrapping) re-seeds all live string IDs across the rotating slab,
      // alternate active slab, and adaptive _preWakeRing into trace-next.strings.jsonl before writing slab bytes,
      // advancing _nextStringId = maxLiveSid + 1 (or 1 when empty) so 100% of records resolve without collisions.
      /**
       * @param {string} dir - Trace directory path.
       * @param {number} seg - Segment index.
       * @returns {Map<number, string>}
       */
      const readSidecarMap = (dir, seg) => {
        const p = path.join(dir, 'trace-' + seg + '.strings.jsonl');
        const map = new Map();
        const raw = fs.readFileSync(p, 'utf8').trim();
        if (!raw) {
          return map;
        }
        for (const line of raw.split('\n')) {
          const entry = /** @type {{ id: number, str: string }} */ (JSON.parse(line));
          assert.equal(map.has(entry.id), false, 'duplicate string ID ' + entry.id + ' in segment ' + seg);
          map.set(entry.id, entry.str);
        }
        return map;
      };

      /**
       * @param {{ eventId: number, corrId: number, v0: number, v1: number, v2: number, v3: number }} rec - Record.
       * @returns {number}
       */
      const recordStringId = (rec) => {
        switch (rec.eventId) {
          case TRACE_EVENTS.HTTP_SERVER_REQ:
            return rec.corrId;
          case TRACE_EVENTS.FSM_TRANSITION:
          case TRACE_EVENTS.GO2RTC_STREAM_OBS:
            return rec.v3;
          case TRACE_EVENTS.DEC_STDERR:
          case TRACE_EVENTS.ENC_STDERR:
            return rec.v0;
          case TRACE_EVENTS.FRIGATE_EVENT_STEP:
            return rec.v0 === 1 ? rec.v2 : rec.v0 === 4 ? rec.v1 : 0;
          default:
            return 0;
        }
      };

      // 1. Full mode: slab 0 fits in trace-0; strings for slab 1 flush to trace-0.strings.jsonl BEFORE slab 1 rotates
      // to trace-1.ebtr, plus an extra string-bearing record sits in the alternate slab and fresh strings arrive after.
      const fullDir = makeTmpTraceDir('ebtr-m01-full-');
      const recFull = createFlightRecorder({
        traceDir: fullDir,
        mode: 'full',
        maxSegmentBytes: 80_000,
        redact: 'default',
      });
      await recFull.open();

      /** @type {Map<string, string>} */
      const expectedByMono = new Map();

      const s0Reason = recFull.internString('seg0-only-reason');
      recFull.emit(TRACE_EVENTS.FSM_TRANSITION, {camId: 0, v0: 1, v1: 1, v2: 2, v3: s0Reason}, 100.5);
      expectedByMono.set('100.5', 'seg0-only-reason');
      for (let i = 1; i < 2048; i++) {
        recFull.emit(TRACE_EVENTS.DEC_FRAME_OUT, {camId: 0, v0: i}, 100 + i);
      }
      await recFull.flush();

      // Now trace-0 has ~65.7 KB (< 80 KB). Intern 7 strings across all string-bearing event types while slab < 2048,
      // let the pump flush those strings to trace-0.strings.jsonl, then overflow the slab to force rotation to trace-1!
      const sidHttp = recFull.internString('Chrome/120.0.6099.109');
      const sidFsm = recFull.internString('session start: rtsp');
      const sidGo2rtc = recFull.internString('Mozilla/5.0 WebRTC');
      const sidFrgQueue = recFull.internString('person');
      const sidFrgCreate = recFull.internString('1700000088.1234-abcdef');
      const sidDecErr = recFull.internString('rtsp://admin:pw@192.0.2.10:554/live0: Server returned 404 Not Found');
      const sidEncErr = recFull.internString('[out#0/rtsp @ 0x7f11] Non-monotonic DTS; previous: 10, current: 9');
      const sidAltSlab = recFull.internString('alternate-slab-carryover');

      recFull.emit(TRACE_EVENTS.HTTP_SERVER_REQ, {camId: 255, corrId: sidHttp, v0: 2, v3: 200}, 5001.25);
      expectedByMono.set('5001.25', 'Chrome/120.0.6099.109');
      recFull.emit(TRACE_EVENTS.FSM_TRANSITION, {camId: 0, v0: 1, v1: 2, v2: 5, v3: sidFsm}, 5002.25);
      expectedByMono.set('5002.25', 'session start: rtsp');
      recFull.emit(TRACE_EVENTS.GO2RTC_STREAM_OBS, {camId: 0, v3: sidGo2rtc}, 5003.25);
      expectedByMono.set('5003.25', 'Mozilla/5.0 WebRTC');
      recFull.emit(TRACE_EVENTS.FRIGATE_EVENT_STEP, {camId: 0, v0: 1, v1: 1, v2: sidFrgQueue}, 5004.25);
      expectedByMono.set('5004.25', 'person');
      recFull.emit(TRACE_EVENTS.FRIGATE_EVENT_STEP, {camId: 0, v0: 4, v1: sidFrgCreate, v2: 30}, 5005.25);
      expectedByMono.set('5005.25', '1700000088.1234-abcdef');
      recFull.emit(TRACE_EVENTS.DEC_STDERR, {camId: 0, v0: sidDecErr, v1: 3}, 5006.25);
      expectedByMono.set('5006.25', 'rtsp://<redacted>: Server returned 404 Not Found');
      recFull.emit(TRACE_EVENTS.ENC_STDERR, {camId: 0, v0: sidEncErr, v1: 1}, 5007.25);
      expectedByMono.set('5007.25', '[out#0/rtsp] Non-monotonic DTS; previous: <dts>');

      // Wait one pump turn so _pendingStrings flushes to trace-0.strings.jsonl while the partial slab stays in memory!
      await new Promise((resolve) => setImmediate(resolve));

      // Fill the rest of the 2048-record slab (enqueueing it for rotation) AND immediately write one record into the
      // newly swapped active slab using sidAltSlab BEFORE awaiting flush!
      for (let i = 7; i < 2048; i++) {
        recFull.emit(TRACE_EVENTS.DEC_FRAME_OUT, {camId: 0, v0: i}, 6000 + i);
      }
      recFull.emit(TRACE_EVENTS.FSM_TRANSITION, {camId: 0, v0: 1, v1: 5, v2: 8, v3: sidAltSlab}, 9001.5);
      expectedByMono.set('9001.5', 'alternate-slab-carryover');

      // Intern a brand-new string in trace-1 after rotation settles and verify zero ID collision with sidAltSlab!
      await recFull.flush();
      const sidPostRotate = recFull.internString('post-rotation-fresh-string');
      assert.equal(sidPostRotate, sidAltSlab + 1);
      recFull.emit(TRACE_EVENTS.DEC_STDERR, {camId: 0, v0: sidPostRotate, v1: 3}, 9500.5);
      expectedByMono.set('9500.5', 'post-rotation-fresh-string');
      await recFull.flush();

      // Trigger one more empty-string rotation (trace-1 -> trace-2) to prove _nextStringId resets to 1 when empty.
      for (let i = 0; i < 2048; i++) {
        recFull.emit(TRACE_EVENTS.DEC_FRAME_OUT, {camId: 0, v0: i}, 10_000 + i);
      }
      await recFull.flush();
      const sidSeg2Reset = recFull.internString('seg2-reset-to-one');
      assert.equal(sidSeg2Reset, 1);
      recFull.emit(TRACE_EVENTS.ENC_STDERR, {camId: 0, v0: sidSeg2Reset, v1: 0}, 15_000.5);
      expectedByMono.set('15000.5', 'seg2-reset-to-one');

      await recFull.close();

      let verifiedFullCount = 0;
      for (const seg of [0, 1, 2]) {
        const sidecar = readSidecarMap(fullDir, seg);
        const {records} = parseEbtrFile(path.join(fullDir, 'trace-' + seg + '.ebtr'));
        for (const rec of records) {
          const sid = recordStringId(rec);
          if (sid > 0) {
            const expectedStr = expectedByMono.get(String(rec.monoMs));
            assert.ok(expectedStr, 'unexpected string-bearing record at monoMs=' + rec.monoMs);
            assert.equal(sidecar.get(sid), expectedStr, 'segment ' + seg + ' sid=' + sid + ' mismatch');
            verifiedFullCount += 1;
          }
        }
      }
      assert.equal(verifiedFullCount, expectedByMono.size);

      // 2. Adaptive mode (_preWakeRing): idle always-recorded string events sit in active slab after flushing to
      // trace-0.strings.jsonl, then triggerWindow() flushes 2048 _preWakeRing records and forces rotation to trace-1.
      const adaptiveDir = makeTmpTraceDir('ebtr-m01-adaptive-');
      const recAdaptive = createFlightRecorder({
        traceDir: adaptiveDir,
        mode: 'adaptive',
        maxSegmentBytes: 80_000,
        redact: 'default',
      });
      await recAdaptive.open();

      // Fill trace-0 with one 2048-record slab via an initial adaptive window, then close the window.
      recAdaptive.triggerWindow(100, 500);
      for (let i = 0; i < 2048; i++) {
        recAdaptive.emit(TRACE_EVENTS.ENC_STDIN_WRITE, {camId: 0, v0: i}, 100 + i * 0.1);
      }
      await recAdaptive.flush();

      // Window is expired at monoMs >= 1000: emit 2048 idle ring events + 2 always-recorded string-bearing events.
      for (let i = 0; i < 2048; i++) {
        recAdaptive.emit(TRACE_EVENTS.ENC_STDIN_WRITE, {camId: 0, v0: 5000 + i}, 2000 + i);
      }
      const idleHttpSid = recAdaptive.internString('GrafanaAlloy/1.5.0');
      const idleWakeSid = recAdaptive.internString('motion detected on T8214P00000009');
      recAdaptive.emit(TRACE_EVENTS.HTTP_SERVER_REQ, {camId: 255, corrId: idleHttpSid, v0: 1, v3: 200}, 4100.5);
      recAdaptive.emit(TRACE_EVENTS.FSM_TRANSITION, {camId: 0, v0: 1, v1: 1, v2: 2, v3: idleWakeSid}, 4200.5);
      await new Promise((resolve) => setImmediate(resolve));

      // Opening the adaptive window flushes all 2048 pre-wake ring records into the slab, rotating trace-0 -> trace-1!
      recAdaptive.triggerWindow(4300, 30_000);
      const liveAdaptiveSid = recAdaptive.internString('adaptive-post-rotate-stderr');
      recAdaptive.emit(TRACE_EVENTS.DEC_STDERR, {camId: 0, v0: liveAdaptiveSid, v1: 3}, 4400.5);
      await recAdaptive.close();

      /** @type {Map<string, string>} */
      const expectedAdaptive = new Map([
        ['4100.5', 'GrafanaAlloy/1.5.0'],
        ['4200.5', 'motion detected on <serial>'],
        ['4400.5', 'adaptive-post-rotate-stderr'],
      ]);
      let verifiedAdaptiveCount = 0;
      for (const seg of [0, 1]) {
        const sidecar = readSidecarMap(adaptiveDir, seg);
        const {records} = parseEbtrFile(path.join(adaptiveDir, 'trace-' + seg + '.ebtr'));
        for (const rec of records) {
          const sid = recordStringId(rec);
          if (sid > 0) {
            assert.equal(sidecar.get(sid), expectedAdaptive.get(String(rec.monoMs)));
            verifiedAdaptiveCount += 1;
          }
        }
      }
      assert.equal(verifiedAdaptiveCount, expectedAdaptive.size);
    }
  );

  it(
    'logs concise [INFO] confirmation only when tracing is enabled and emits detailed storage, probe, ' +
      'window, rotation, archive, and close diagnostics at [DEBUG]',
    async () => {
      // Verify: disabled tracing stays completely silent; enabled tracing logs one concise [INFO] line at info level
      // (suppressed if initial open fails) and detailed [DEBUG] diagnostics across lifecycle transitions without PII
      // leaks under strict/default redaction or duplicate window/sidecar-cap spam.
      /** @type {string[]} */
      const capturedLogs = [];
      const origConsoleLog = console.log;
      console.log = (/** @type {unknown} */ line) => {
        capturedLogs.push(String(line));
      };

      try {
        initLogger('debug');
        assert.equal(await initTraceSession([], {traceDir: ''}), null);
        await closeTraceSession();
        assert.equal(capturedLogs.length, 0);

        initLogger('info');
        const badBase = makeTmpTraceDir('ebtr-log-bad-');
        const blocker = path.join(badBase, 'blocker-file');
        fs.writeFileSync(blocker, 'x', 'utf8');
        await initTraceSession([], {traceDir: path.join(blocker, 'traces')});
        await closeTraceSession();
        assert.equal(capturedLogs.filter((l) => l.includes('[INFO ]')).length, 0);
        assert.equal(capturedLogs.filter((l) => l.includes('[WARN ]')).length, 1);

        capturedLogs.length = 0;
        const infoDir = makeTmpTraceDir('ebtr-log-info-');
        const cams = [
          {getName: () => 'front_door', getMode: () => 'p2p'},
          {getName: () => 'backyard_cam', getMode: () => 'rtsp'},
        ];
        await initTraceSession(cams, {
          traceDir: infoDir,
          mode: 'adaptive',
          maxMb: 64,
          keepRuns: 5,
          redact: 'default',
          probeOpts: {procStatPath: path.join(infoDir, 'missing-proc-stat')},
        });
        traceEmit(TRACE_EVENTS.DEC_FRAME_OUT, {camId: 0, v0: 1}, 1000);
        triggerTraceWindow(1100, 40000);
        await closeTraceSession();

        const infoLines = capturedLogs.filter((l) => l.includes('[INFO ]'));
        assert.equal(infoLines.length, 1);
        assert.equal(capturedLogs.length, 1);
        assert.match(infoLines[0], /\[bridge\] flight recorder tracing enabled\b/);
        assert.equal(infoLines[0].includes('dir=' + infoDir), true);
        assert.match(infoLines[0], /\bmode=adaptive\b/);
        assert.match(infoLines[0], /\bmaxMb=64\b/);
        assert.match(infoLines[0], /\bkeepRuns=5\b/);
        assert.match(infoLines[0], /\bredact=default\b/);
        assert.match(infoLines[0], /\bcameras=2\b/);

        capturedLogs.length = 0;
        initLogger('debug');
        const debugDir = makeTmpTraceDir('ebtr-log-debug-');
        const baseWallMs = new Date(2026, 11, 2, 14, 0, 0, 125).getTime();
        await initTraceSession(cams, {
          traceDir: debugDir,
          mode: 'adaptive',
          maxMb: 4,
          keepRuns: 2,
          redact: 'default',
          epochWallMs: baseWallMs,
          epochPerfMs: 500,
          probeOpts: {procStatPath: path.join(debugDir, 'missing-proc-stat')},
        });

        assert.equal(capturedLogs.filter((l) => l.includes('[INFO ]')).length, 1);
        const initDebug = capturedLogs.filter((l) => l.includes('[DEBUG]'));
        assert.equal(
          initDebug.some(
            (l) =>
              l.includes('segment=trace-0.ebtr') &&
              l.includes('sidecar=trace-0.strings.jsonl') &&
              l.includes('startedAt=2026-12-02 14:00:00.125') &&
              l.includes('segments=4') &&
              l.includes('segmentMaxBytes=1048576') &&
              l.includes('slabBytes=65536') &&
              l.includes('preWakeRingRecords=2048') &&
              l.includes('maxInternedStrings=512') &&
              l.includes('headerBytes=') &&
              l.includes('cameras=[0:front_door(p2p), 1:backyard_cam(rtsp)]')
          ),
          true,
          'expected detailed storage initialization debug log, got:\n' + initDebug.join('\n')
        );
        assert.equal(
          initDebug.some(
            (l) =>
              l.includes('runtime probes active') &&
              l.includes('channels=http.server+undici') &&
              l.includes('gcObserver=') &&
              l.includes('procStat=unavailable') &&
              l.includes('sampleIntervalMs=1000')
          ),
          true,
          'expected detailed runtime probes debug log, got:\n' + initDebug.join('\n')
        );

        capturedLogs.length = 0;
        traceEmit(TRACE_EVENTS.DEC_FRAME_OUT, {camId: 0, v0: 10}, 1000);
        traceEmit(TRACE_EVENTS.DEC_FRAME_OUT, {camId: 0, v0: 11}, 1050);
        triggerTraceWindow(1200, 40000);
        triggerTraceWindow(1500, 40000);
        const windowLogs = capturedLogs.filter((l) => l.includes('adaptive capture window opened'));
        assert.equal(windowLogs.length, 1);
        assert.match(windowLogs[0], /\bholdMs=40000\b/);
        assert.match(windowLogs[0], /\bpreWakeRecords=2\b/);

        capturedLogs.length = 0;
        for (let i = 1; i <= 515; i++) {
          internTraceString('ua-entry-' + i);
        }
        const capLogs = capturedLogs.filter((l) => l.includes('string sidecar reached cap'));
        assert.equal(capLogs.length, 1);
        assert.match(capLogs[0], /\bsegment=trace-0\.strings\.jsonl\b/);
        assert.match(capLogs[0], /\bmaxEntries=512\b/);

        capturedLogs.length = 0;
        const activeRec = await initTraceSession(cams, {
          traceDir: debugDir,
          mode: 'full',
          maxMb: 4,
          keepRuns: 2,
          redact: 'strict',
          epochWallMs: baseWallMs + 60_000,
          epochPerfMs: 1000,
          autoProbes: false,
          cameras: [{name: 'secret_nursery_cam', mode: 'p2p'}],
        });
        assert.ok(activeRec);
        assert.equal(
          capturedLogs.some((l) => l.includes('archived previous run to run-2026-12-02_14-00-00')),
          true
        );
        assert.equal(
          capturedLogs.some((l) => l.includes('runtime probes skipped (autoProbes=false)')),
          true
        );
        assert.equal(
          capturedLogs.some((l) => l.includes('sidecar=disabled') && l.includes('cameras=[0:cam_0(p2p)]')),
          true
        );
        assert.equal(
          capturedLogs.some((l) => l.includes('secret_nursery_cam')),
          false
        );

        capturedLogs.length = 0;
        const vec = new Int32Array([0, 0, 1, 0, 0, 0, 0]);
        for (let slabIdx = 0; slabIdx < 17; slabIdx++) {
          for (let r = 0; r < 2048; r++) {
            activeRec.emit(TRACE_EVENTS.DEC_FRAME_OUT, vec, 2000 + slabIdx * 100 + r * 0.01);
          }
          await activeRec.flush();
        }
        assert.equal(capturedLogs.filter((l) => l.includes('[INFO ]')).length, 0);
        const rotateLogs = capturedLogs.filter((l) => l.includes('rotated segment'));
        assert.equal(rotateLogs.length, 1);
        assert.match(rotateLogs[0], /trace-0\.ebtr -> trace-1\.ebtr/);
        assert.match(rotateLogs[0], /\brotations=1\b/);
        assert.match(rotateLogs[0], /\brecordsWritten=/);

        capturedLogs.length = 0;
        await closeTraceSession();
        const closeLogs = capturedLogs.filter((l) => l.includes('flight recorder closed'));
        assert.equal(closeLogs.length, 1);
        assert.equal(closeLogs[0].includes('dir=' + debugDir), true);
        assert.match(closeLogs[0], /\bsegment=trace-1\.ebtr\b/);
        assert.match(closeLogs[0], /\brecordsWritten=/);
        assert.match(closeLogs[0], /\brotations=1\b/);

        capturedLogs.length = 0;
        const recRun3 = createFlightRecorder({
          traceDir: debugDir,
          mode: 'adaptive',
          maxMb: 4,
          keepRuns: 2,
          redact: 'default',
          epochWallMs: baseWallMs + 120_000,
          epochPerfMs: 1500,
        });
        await recRun3.open();
        await recRun3.close();
        assert.equal(
          capturedLogs.some((l) => l.includes('pruned expired run archives') && l.includes('run-2026-12-02_14-00-00')),
          true
        );

        capturedLogs.length = 0;
        const recRun4 = createFlightRecorder({
          traceDir: debugDir,
          mode: 'adaptive',
          maxMb: 4,
          keepRuns: 1,
          redact: 'default',
          epochWallMs: baseWallMs + 180_000,
          epochPerfMs: 2000,
        });
        await recRun4.open();
        await recRun4.close();
        assert.equal(
          capturedLogs.some((l) => l.includes('cleared previous trace runs for keepRuns=1')),
          true
        );
      } finally {
        console.log = origConsoleLog;
      }
    }
  );
});

describe('Offline trace-tool CLI and Zero-PII extractor (scripts/trace-tool.js)', () => {
  const SESSION_IDLE = SESSION_STATE_CODES[SESSION_STATES.IDLE];
  const SESSION_WAKING_RTSP = SESSION_STATE_CODES[SESSION_STATES.WAKING_RTSP];
  const SESSION_WAKING_P2P = SESSION_STATE_CODES[SESSION_STATES.WAKING_P2P];
  const SESSION_HANDSHAKING_BF = SESSION_STATE_CODES[SESSION_STATES.HANDSHAKING_BACKFILL];
  const SESSION_STREAMING_LIVE = SESSION_STATE_CODES[SESSION_STATES.STREAMING_LIVE];
  const SESSION_PLAYING_BF = SESSION_STATE_CODES[SESSION_STATES.PLAYING_BACKFILL];
  const SESSION_COOLDOWN = SESSION_STATE_CODES[SESSION_STATES.COOLDOWN];

  /**
   * Builds an in-memory capture stream compatible with CLI stdout/stderr writers.
   *
   * @returns {{ stream: NodeJS.WriteStream, getText: () => string }}
   */
  function createCaptureStream() {
    /** @type {string[]} */
    const chunks = [];
    const stream = /** @type {unknown} */ ({
      write(/** @type {string|Uint8Array} */ chunk) {
        chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      },
    });
    return {
      stream: /** @type {NodeJS.WriteStream} */ (stream),
      getText: () => chunks.join(''),
    };
  }

  /**
   * Encodes an `ENC_STDIN_WRITE.v2` word from `(sceneTag, meanY)`.
   *
   * @param {number} sceneTag - `SCENE_TAGS.*` code.
   * @param {number} [meanY=128] - Mean luma byte.
   * @returns {number}
   */
  function packSceneLuma(sceneTag, meanY = 128) {
    return (sceneTag & 0xff) | ((meanY & 0xff) << 8);
  }

  it(
    'infers live p2p mode on backfill-configured cameras, extracts all sessions by default with Zero-PII ' +
      'metadata, supports --out -, and prints progress',
    async () => {
      // Verify: trace-tool inspect/extract resolves lowercase SESSION_STATE_CODES (never misclassifying live P2P on a
      // backfill camera), extracts all sessions + FSM/clocks/hypotheses without requiring --session, supports default
      // output path and --out -, and strips camera names/PII from replay fixtures.
      const traceDir = makeTmpTraceDir('ebtr-trace-tool-');
      const rec = createFlightRecorder({
        traceDir,
        mode: 'full',
        maxMb: 4,
        redact: 'default',
        cameras: [
          {name: 'secret_porch_backfill_cam', mode: 'backfill'},
          {name: 'secret_driveway_rtsp_cam', mode: 'rtsp'},
        ],
      });
      await rec.open();

      // Session 1 on cam 0 (configured mode='backfill', actual session is live P2P after a 20s wake gap).
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {
          camId: 0,
          flags: TRACE_FLAGS.OK,
          corrId: 1,
          v0: FSM_KINDS.SESSION,
          v1: SESSION_IDLE,
          v2: SESSION_WAKING_P2P,
          v3: rec.internString('viewer_attached'),
        },
        1000
      );
      rec.emit(
        TRACE_EVENTS.HTTP_SERVER_REQ,
        {camId: 255, flags: TRACE_FLAGS.OK, corrId: 0, v0: HTTP_TRACE_ROUTES.STATUS, v1: 2400, v2: 12, v3: 200},
        5000
      );
      rec.emit(TRACE_EVENTS.DEC_SPAWN, {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: 1, v1: 4321}, 21000);
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {
          camId: 0,
          flags: TRACE_FLAGS.OK,
          corrId: 1,
          v0: FSM_KINDS.SESSION,
          v1: SESSION_WAKING_P2P,
          v2: SESSION_STREAMING_LIVE,
          v3: 0,
        },
        21050
      );
      rec.emit(
        TRACE_EVENTS.P2P_VIDEO_PKT,
        {camId: 0, flags: TRACE_FLAGS.OK | TRACE_FLAGS.KEYFRAME, corrId: 1, v0: 48000, v1: 15, v2: 15, v3: 0},
        21000
      );
      rec.emit(
        TRACE_EVENTS.P2P_VIDEO_PKT,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: 6200, v1: 16, v2: 15, v3: 0},
        21067
      );
      rec.emit(
        TRACE_EVENTS.P2P_AUDIO_PKT,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: 160, v1: 0, v2: 0, v3: 0},
        21020
      );
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {
          camId: 0,
          flags: TRACE_FLAGS.OK,
          corrId: 1,
          v0: FSM_KINDS.SESSION,
          v1: SESSION_STREAMING_LIVE,
          v2: SESSION_COOLDOWN,
          v3: 0,
        },
        21200
      );

      // Session 1 on cam 1 (RTSP session with DEC_FRAME_OUT + correlated LIVE_QUEUE_BUF drop).
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {
          camId: 1,
          flags: TRACE_FLAGS.OK,
          corrId: 1,
          v0: FSM_KINDS.SESSION,
          v1: SESSION_IDLE,
          v2: SESSION_WAKING_RTSP,
          v3: 0,
        },
        2000
      );
      rec.emit(
        TRACE_EVENTS.DEC_FRAME_OUT,
        {camId: 1, flags: TRACE_FLAGS.OK, corrId: 1, v0: 111, v1: 120, v2: 0, v3: 3},
        2500
      );
      rec.emit(
        TRACE_EVENTS.DEC_FRAME_OUT,
        {camId: 1, flags: TRACE_FLAGS.OK, corrId: 1, v0: 222, v1: 121, v2: 450000, v3: 3},
        2950
      );
      rec.emit(
        TRACE_EVENTS.LIVE_QUEUE_BUF,
        {camId: 1, flags: TRACE_FLAGS.DROPPED | TRACE_FLAGS.ANOMALY, corrId: 1, v0: 30, v1: 1, v2: 1, v3: 0},
        2955
      );
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {
          camId: 1,
          flags: TRACE_FLAGS.OK,
          corrId: 1,
          v0: FSM_KINDS.SESSION,
          v1: SESSION_WAKING_RTSP,
          v2: SESSION_COOLDOWN,
          v3: 0,
        },
        3100
      );
      await rec.close();

      // 1. inspect --json must classify cam 0 session 1 as 'p2p' (not 'backfill') with zero false H2 hypothesis.
      assert.equal(typeof traceTool.runCli, 'function');
      const inspectOut = createCaptureStream();
      const inspectErr = createCaptureStream();
      const inspectCode = traceTool.runCli(['inspect', traceDir, '--json'], {
        stdout: inspectOut.stream,
        stderr: inspectErr.stream,
      });
      assert.equal(inspectCode, 0);
      const inspectReport = JSON.parse(inspectOut.getText());
      assert.equal(inspectReport.sessions.length, 2);
      const sessCam0 = inspectReport.sessions.find((/** @type {{cameraId: number}} */ s) => s.cameraId === 0);
      assert.ok(sessCam0);
      assert.equal(sessCam0.mode, 'p2p');
      assert.equal(
        sessCam0.hypotheses.some((/** @type {{id: string}} */ h) => h.id === 'H2'),
        false
      );

      // 2. extract with no --session and no --out uses defaultOutPath, prints progress, and extracts ALL sessions.
      const defaultOutPath = path.join(traceDir, 'default-replay.json');
      const extractOut = createCaptureStream();
      const extractErr = createCaptureStream();
      const extractCode = traceTool.runCli(['extract', traceDir], {
        stdout: extractOut.stream,
        stderr: extractErr.stream,
        defaultOutPath,
      });
      assert.equal(extractCode, 0);
      assert.equal(fs.existsSync(defaultOutPath), true);
      const progressText = extractErr.getText();
      assert.match(progressText, /\[trace-tool\].*2 session\(s\)/);
      assert.match(progressText, /cam_0 session 1/);
      assert.match(progressText, /cam_1 session 1/);

      const rawJson = fs.readFileSync(defaultOutPath, 'utf8');
      assert.equal(rawJson.includes('secret_porch_backfill_cam'), false);
      assert.equal(rawJson.includes('secret_driveway_rtsp_cam'), false);
      assert.equal(rawJson.includes('viewer_attached'), false);

      const bundle = JSON.parse(rawJson);
      assert.equal(bundle.schema, 1);
      assert.equal(bundle.camera, 'cam_0');
      assert.equal(bundle.mode, 'p2p');
      assert.equal(bundle.leadInMs, 20000);
      assert.equal(bundle.videoPackets.length, 2);
      assert.equal(bundle.audioPackets.length, 1);
      assert.ok(Array.isArray(bundle.fsmTransitions) && bundle.fsmTransitions.length >= 3);
      assert.equal(bundle.fsmTransitions[0].to, 'waking_p2p');
      assert.ok(bundle.clocks && typeof bundle.clocks === 'object');
      assert.equal(Array.isArray(bundle.sessions), true);
      assert.equal(bundle.sessions.length, 2);
      assert.deepEqual(bundle.summary.cameras, [
        {camera: 'cam_0', configuredMode: 'backfill'},
        {camera: 'cam_1', configuredMode: 'rtsp'},
      ]);

      // 3. extract --out - writes the bundle to stdout without touching disk.
      const stdoutCap = createCaptureStream();
      const stderrCap = createCaptureStream();
      const stdoutCode = traceTool.runCli(['extract', traceDir, '--out', '-'], {
        stdout: stdoutCap.stream,
        stderr: stderrCap.stream,
      });
      assert.equal(stdoutCode, 0);
      const stdoutBundle = JSON.parse(stdoutCap.getText());
      assert.equal(stdoutBundle.sessions.length, 2);
      assert.match(stderrCap.getText(), /-> stdout \(/);

      // 4. loadReplayEnvelope loads primary session by default and supports sessionSelector for any extracted session.
      const primaryEnv = traceTool.loadReplayEnvelope(defaultOutPath);
      assert.equal(primaryEnv.mode, 'p2p');
      assert.equal(primaryEnv.camera, 'cam_0');
      assert.equal(primaryEnv.leadInMs, 20000);

      const secondEnv = traceTool.loadReplayEnvelope(defaultOutPath, {sessionSelector: 'cam_1:1'});
      assert.equal(secondEnv.mode, 'rtsp');
      assert.equal(secondEnv.camera, 'cam_1');
      assert.equal(secondEnv.videoPackets.length, 2);
    }
  );

  it(
    'correlates monoMs events to local YYYY-MM-DD HH:MM:SS.mmm wallclock timestamps and lists rotated run-* ' +
      'archives in inspect and extract',
    async () => {
      // Verify: trace-tool maps monoMs via CLOCK_SYNC / header anchors to local log-correlatable timestamps across
      // inspect (text + JSON) and extract (summary, sessions, fsmTransitions, probes) and reports rotated run-* dirs.
      const traceDir = makeTmpTraceDir('ebtr-tool-timestamps-');
      const run1WallMs = new Date(2026, 11, 2, 11, 0, 0, 0).getTime();
      const run2WallMs = new Date(2026, 11, 2, 11, 30, 0, 0).getTime();

      const rec1 = createFlightRecorder({
        traceDir,
        mode: 'full',
        maxMb: 4,
        keepRuns: 5,
        redact: 'default',
        epochWallMs: run1WallMs,
        epochPerfMs: 1000,
        cameras: [{name: 'private_front_cam', mode: 'p2p'}],
      });
      await rec1.open();
      rec1.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: FSM_KINDS.SESSION, v1: SESSION_IDLE, v2: SESSION_WAKING_P2P},
        1500
      );
      await rec1.close();

      const rec2 = createFlightRecorder({
        traceDir,
        mode: 'full',
        maxMb: 4,
        keepRuns: 5,
        redact: 'default',
        epochWallMs: run2WallMs - 10_000,
        epochPerfMs: 2000,
        cameras: [{name: 'private_front_cam', mode: 'p2p'}],
      });
      await rec2.open();
      const syncLow = run2WallMs | 0;
      const syncHigh = Math.floor(run2WallMs / 0x100000000) | 0;
      rec2.emit(TRACE_EVENTS.CLOCK_SYNC, {camId: 255, v0: syncLow, v1: syncHigh}, 2000);
      rec2.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 7, v0: FSM_KINDS.SESSION, v1: SESSION_IDLE, v2: SESSION_WAKING_P2P},
        3250
      );
      rec2.emit(
        TRACE_EVENTS.HTTP_SERVER_REQ,
        {camId: 255, flags: TRACE_FLAGS.OK, corrId: 0, v0: HTTP_TRACE_ROUTES.STATUS, v1: 1800, v2: 4, v3: 200},
        4000
      );
      rec2.emit(
        TRACE_EVENTS.P2P_VIDEO_PKT,
        {camId: 0, flags: TRACE_FLAGS.OK | TRACE_FLAGS.KEYFRAME, corrId: 7, v0: 32000, v1: 15, v2: 15},
        5500
      );
      rec2.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {
          camId: 0,
          flags: TRACE_FLAGS.OK,
          corrId: 7,
          v0: FSM_KINDS.SESSION,
          v1: SESSION_WAKING_P2P,
          v2: SESSION_COOLDOWN,
        },
        7500
      );
      await rec2.close();

      const textOut = createCaptureStream();
      const textErr = createCaptureStream();
      assert.equal(traceTool.runCli(['inspect', traceDir], {stdout: textOut.stream, stderr: textErr.stream}), 0);
      const renderedText = textOut.getText();
      assert.match(renderedText, /2026-12-02 11:30:01\.250 -> 2026-12-02 11:30:05\.500/);
      assert.match(renderedText, /Archived runs \(1\): run-2026-12-02_11-00-00/);

      const jsonOut = createCaptureStream();
      assert.equal(
        traceTool.runCli(['inspect', traceDir, '--json'], {stdout: jsonOut.stream, stderr: textErr.stream}),
        0
      );
      const report = JSON.parse(jsonOut.getText());
      assert.deepEqual(report.archivedRuns, ['run-2026-12-02_11-00-00']);
      assert.equal(report.sessions[0].startedAt, '2026-12-02 11:30:01.250');
      assert.equal(report.sessions[0].endedAt, '2026-12-02 11:30:05.500');

      const archOut = createCaptureStream();
      assert.equal(
        traceTool.runCli(['inspect', path.join(traceDir, 'run-2026-12-02_11-00-00'), '--json'], {
          stdout: archOut.stream,
          stderr: textErr.stream,
        }),
        0
      );
      const archReport = JSON.parse(archOut.getText());
      assert.equal(archReport.sessions[0].sessionId, 1);
      assert.equal(archReport.sessions[0].startedAt, '2026-12-02 11:00:00.500');

      const outJsonPath = path.join(traceDir, 'extracted-ts.json');
      const extErr = createCaptureStream();
      assert.equal(
        traceTool.runCli(['extract', traceDir, '--out', outJsonPath], {stdout: textOut.stream, stderr: extErr.stream}),
        0
      );
      const rawExtracted = fs.readFileSync(outJsonPath, 'utf8');
      assert.equal(rawExtracted.includes('private_front_cam'), false);
      const extracted = JSON.parse(rawExtracted);
      assert.deepEqual(extracted.summary.archivedRuns, ['run-2026-12-02_11-00-00']);
      assert.equal(extracted.startedAt, '2026-12-02 11:30:01.250');
      assert.equal(extracted.endedAt, '2026-12-02 11:30:05.500');
      assert.equal(extracted.firstMediaAt, '2026-12-02 11:30:03.500');
      assert.equal(extracted.fsmTransitions[0].ts, '2026-12-02 11:30:01.250');
      assert.equal(extracted.probes[0].ts, '2026-12-02 11:30:02.000');
    }
  );

  it(
    'caps session capture at terminal SESSION -> IDLE | COOLDOWN and correlates ' + 'LIVE_QUEUE_BUF / BF_FRAME_COMMIT',
    async () => {
      // Verify: delayed SIGKILL DEC_EXIT tails after SESSION -> IDLE / COOLDOWN never stretch session duration or sweep
      // post-end CARD_ASLEEP / ENC_PROGRESS / HTTP probes into ended or overlapping sessions, while LIVE_QUEUE_BUF and
      // BF_FRAME_COMMIT remain correlated by sessionId.
      const traceDir = makeTmpTraceDir('ebtr-session-cutoff-');
      const rec = createFlightRecorder({
        traceDir,
        mode: 'full',
        maxMb: 4,
        cameras: [{name: 'cam_cutoff', mode: 'rtsp'}],
      });
      await rec.open();

      // Session 1: active [1000..4000], ends at SESSION -> IDLE (4000), delayed SIGKILL DEC_EXIT at 6000.
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: FSM_KINDS.SESSION, v1: SESSION_IDLE, v2: SESSION_WAKING_RTSP},
        1000
      );
      rec.emit(
        TRACE_EVENTS.ENC_STDIN_WRITE,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: 1001, v1: 66667, v2: packSceneLuma(SCENE_TAGS.RAW_LIVE)},
        2000
      );
      rec.emit(
        TRACE_EVENTS.ENC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 0, v0: 10, v1: 667, v2: 100, v3: 240},
        2100
      );
      rec.emit(
        TRACE_EVENTS.ENC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 0, v0: 40, v1: 2667, v2: 200, v3: 240},
        3900
      );
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {
          camId: 0,
          flags: TRACE_FLAGS.OK,
          corrId: 1,
          v0: FSM_KINDS.SESSION,
          v1: SESSION_STREAMING_LIVE,
          v2: SESSION_IDLE,
        },
        4000
      );
      // Post-end idle writes, progress, and probes at 4300..4800 must NOT leak into session 1.
      rec.emit(
        TRACE_EVENTS.ENC_STDIN_WRITE,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 0, v0: 9999, v1: 200000, v2: packSceneLuma(SCENE_TAGS.CARD_ASLEEP)},
        4300
      );
      rec.emit(
        TRACE_EVENTS.ENC_STDIN_WRITE,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 0, v0: 9999, v1: 300000, v2: packSceneLuma(SCENE_TAGS.CARD_ASLEEP)},
        4600
      );
      rec.emit(
        TRACE_EVENTS.ENC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 0, v0: 99, v1: 6600, v2: 400, v3: 240},
        4700
      );
      rec.emit(
        TRACE_EVENTS.HTTP_SERVER_REQ,
        {camId: 255, flags: TRACE_FLAGS.OK, corrId: 0, v0: HTTP_TRACE_ROUTES.STATUS, v1: 2000, v2: 2, v3: 200},
        4800
      );
      // Session 2 starts at 5000 (backfill with BF_FRAME_COMMIT and LIVE_QUEUE_BUF), before Session 1's DEC_EXIT!
      rec.emit(
        TRACE_EVENTS.BF_FRAME_COMMIT,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 1, v1: 1, v2: 0, v3: 0},
        5000
      );
      rec.emit(
        TRACE_EVENTS.LIVE_QUEUE_BUF,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 4, v1: 0, v2: 0, v3: 0},
        5200
      );
      // Delayed SIGKILL DEC_EXIT for Session 1 at 6000 (after Session 2 started).
      rec.emit(TRACE_EVENTS.DEC_EXIT, {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: 3, v1: -1}, 6000);
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {
          camId: 0,
          flags: TRACE_FLAGS.OK,
          corrId: 2,
          v0: FSM_KINDS.SESSION,
          v1: SESSION_PLAYING_BF,
          v2: SESSION_COOLDOWN,
        },
        7000
      );
      await rec.close();

      const out = createCaptureStream();
      const err = createCaptureStream();
      assert.equal(traceTool.runCli(['inspect', traceDir, '--json'], {stdout: out.stream, stderr: err.stream}), 0);
      const report = JSON.parse(out.getText());
      assert.equal(report.sessions.length, 2);

      const s1 = report.sessions.find((/** @type {{sessionId: number}} */ s) => s.sessionId === 1);
      const s2 = report.sessions.find((/** @type {{sessionId: number}} */ s) => s.sessionId === 2);
      assert.ok(s1 && s2);
      assert.equal(s1.durationMs, 3000);
      assert.equal(s1.clocks.encWriteMono.writes, 1);
      assert.equal(s1.clocks.encMuxOutTime.muxFrames, 30);
      assert.equal(s1.clocks.encMuxOutTime.outTimeSpanMs, 2000);
      assert.equal(s1.probes.httpRequests, 0);

      assert.equal(s2.mode, 'backfill');
      assert.equal(s2.durationMs, 2000);
      assert.equal(s2.clocks.decodeMono.maxLiveQueueDepth, 4);
    }
  );

  it(
    'sums monotonic per-spawn deltas for AUDIO_TICK_OUT, ENC_PROGRESS, and DEC_PROGRESS ' +
      'with 0 span on <= 1 sample',
    async () => {
      // Verify: single-sample sessions report 0 span (never raw persistent encoder lifetime counters), and sessions
      // spanning ENC_SPAWN / DEC_SPAWN resets sum monotonic per-spawn deltas cleanly without bogus PTS jumps or drift.
      const traceDir = makeTmpTraceDir('ebtr-multispawn-spans-');
      const rec = createFlightRecorder({
        traceDir,
        mode: 'full',
        maxMb: 4,
        cameras: [{name: 'cam_spawn', mode: 'rtsp'}],
      });
      await rec.open();

      // Session 1: single sample each for AUDIO_TICK_OUT, ENC_PROGRESS, DEC_PROGRESS -> all spans must be 0.
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: FSM_KINDS.SESSION, v1: SESSION_IDLE, v2: SESSION_WAKING_RTSP},
        1000
      );
      rec.emit(
        TRACE_EVENTS.AUDIO_TICK_OUT,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: 640000, v1: 640000, v2: 0, v3: 0},
        1100
      );
      rec.emit(
        TRACE_EVENTS.ENC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 0, v0: 9600, v1: 640000, v2: 5000, v3: 240},
        1200
      );
      rec.emit(
        TRACE_EVENTS.DEC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: 5, v1: 333, v2: 0, v3: 3},
        1300
      );
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {
          camId: 0,
          flags: TRACE_FLAGS.OK,
          corrId: 1,
          v0: FSM_KINDS.SESSION,
          v1: SESSION_WAKING_RTSP,
          v2: SESSION_IDLE,
        },
        1500
      );

      // Session 2: spans mid-session ENC_SPAWN and DEC_SPAWN resets.
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: FSM_KINDS.SESSION, v1: SESSION_IDLE, v2: SESSION_WAKING_RTSP},
        2000
      );
      // Spawn 1 audio (+192 media / +192 wall, baseline drift -50), enc (+30 frames / +2000 ms), dec (+1000 ms).
      rec.emit(
        TRACE_EVENTS.AUDIO_TICK_OUT,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 1000, v1: 1050, v2: -50, v3: 0},
        2100
      );
      rec.emit(
        TRACE_EVENTS.AUDIO_TICK_OUT,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 1192, v1: 1242, v2: -50, v3: 0},
        2292
      );
      rec.emit(
        TRACE_EVENTS.ENC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 0, v0: 100, v1: 6667, v2: 100, v3: 240},
        2300
      );
      rec.emit(
        TRACE_EVENTS.ENC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 0, v0: 130, v1: 8667, v2: 200, v3: 240},
        4300
      );
      rec.emit(
        TRACE_EVENTS.DEC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 15, v1: 1000, v2: 0, v3: 3},
        2400
      );
      rec.emit(
        TRACE_EVENTS.DEC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 30, v1: 2000, v2: 0, v3: 3},
        3400
      );
      // Mid-session encoder + decoder respawn resets counters back near 0.
      rec.emit(TRACE_EVENTS.ENC_SPAWN, {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 1, v1: 999}, 4500);
      rec.emit(TRACE_EVENTS.DEC_SPAWN, {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 3, v1: 1000}, 4510);
      // Spawn 2 audio (+192 media / +192 wall, baseline drift 0), enc (+40 frames / +2666 ms), dec (+1000 ms).
      rec.emit(
        TRACE_EVENTS.AUDIO_TICK_OUT,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 64, v1: 64, v2: 0, v3: 0},
        4600
      );
      rec.emit(
        TRACE_EVENTS.AUDIO_TICK_OUT,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 256, v1: 256, v2: 0, v3: 0},
        4792
      );
      rec.emit(
        TRACE_EVENTS.ENC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 0, v0: 10, v1: 667, v2: 50, v3: 240},
        4800
      );
      rec.emit(
        TRACE_EVENTS.ENC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 0, v0: 50, v1: 3333, v2: 150, v3: 240},
        7466
      );
      rec.emit(
        TRACE_EVENTS.DEC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 7, v1: 500, v2: 0, v3: 3},
        5000
      );
      rec.emit(
        TRACE_EVENTS.DEC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 22, v1: 1500, v2: 0, v3: 3},
        6000
      );
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {
          camId: 0,
          flags: TRACE_FLAGS.OK,
          corrId: 2,
          v0: FSM_KINDS.SESSION,
          v1: SESSION_STREAMING_LIVE,
          v2: SESSION_IDLE,
        },
        7600
      );
      await rec.close();

      const out = createCaptureStream();
      const err = createCaptureStream();
      assert.equal(traceTool.runCli(['inspect', traceDir, '--json'], {stdout: out.stream, stderr: err.stream}), 0);
      const report = JSON.parse(out.getText());
      const s1 = report.sessions.find((/** @type {{sessionId: number}} */ s) => s.sessionId === 1);
      const s2 = report.sessions.find((/** @type {{sessionId: number}} */ s) => s.sessionId === 2);
      assert.ok(s1 && s2);

      // Single-sample session reports 0 across all cumulative counter spans.
      assert.equal(s1.clocks.sourcePts.outTimeSpanMs, 0);
      assert.equal(s1.clocks.audioMedia.audioMediaSpanMs, 0);
      assert.equal(s1.clocks.audioMedia.wallSpanMs, 0);
      assert.equal(s1.clocks.audioMedia.sessionDriftMs, 0);
      assert.equal(s1.clocks.encMuxOutTime.muxFrames, 0);
      assert.equal(s1.clocks.encMuxOutTime.outTimeSpanMs, 0);

      // Multi-spawn session sums per-spawn monotonic deltas cleanly.
      assert.equal(s2.clocks.audioMedia.audioMediaSpanMs, 384);
      assert.equal(s2.clocks.audioMedia.wallSpanMs, 384);
      assert.equal(s2.clocks.audioMedia.sessionDriftMs, 0);
      assert.equal(s2.clocks.audioMedia.maxAbsDriftMs, 0);
      assert.equal(s2.clocks.encMuxOutTime.muxFrames, 70);
      assert.equal(s2.clocks.encMuxOutTime.outTimeSpanMs, 4666);
      assert.equal(s2.clocks.sourcePts.outTimeSpanMs, 2000);
      assert.equal(s2.clocks.sourcePts.ptsJumpCount, 0);
    }
  );

  it(
    'refines H1 (excludes backfill, CARD_*/SNAPSHOT_FALLBACK, static source), ' +
      'H5 (jitter/nearby pause), and H6 (>=50ms)',
    async () => {
      // Verify: H1 skips backfill, CARD_*/SNAPSHOT_FALLBACK, and static live scenes with fresh DEC_FRAME_OUT (<250ms)
      // while still flagging genuine live freezes; H5 requires >50ms loop/tick jitter or >=20ms GC/HTTP/WS pause within
      // 250ms of a >250ms write gap; H6 requires >=50ms drain stalls (ignoring transient <50ms drains).
      const traceDir = makeTmpTraceDir('ebtr-heuristics-');
      const rec = createFlightRecorder({
        traceDir,
        mode: 'full',
        maxMb: 4,
        cameras: [{name: 'cam_heur', mode: 'rtsp'}],
      });
      await rec.open();

      // Session 1: backfill repeating identical hash for 400ms -> NO H1.
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {
          camId: 0,
          flags: TRACE_FLAGS.OK,
          corrId: 1,
          v0: FSM_KINDS.SESSION,
          v1: SESSION_IDLE,
          v2: SESSION_HANDSHAKING_BF,
        },
        1000
      );
      for (let i = 0; i < 7; i++) {
        rec.emit(
          TRACE_EVENTS.ENC_STDIN_WRITE,
          {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: 4242, v1: 66667, v2: packSceneLuma(SCENE_TAGS.RAW_LIVE)},
          1050 + i * 67
        );
      }
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: FSM_KINDS.SESSION, v1: SESSION_PLAYING_BF, v2: SESSION_IDLE},
        1600
      );

      // Session 2: live RTSP with CARD_WAKING + SNAPSHOT_FALLBACK repeats + static source (fresh DEC_FRAME_OUT <250ms),
      // plus benign 12ms ENC_STDIN_DRAIN, routine 2ms /api/status, 8ms GC, 40ms tick jitter, and 30ms GC far from gap.
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: FSM_KINDS.SESSION, v1: SESSION_IDLE, v2: SESSION_WAKING_RTSP},
        2000
      );
      for (let i = 0; i < 4; i++) {
        rec.emit(
          TRACE_EVENTS.ENC_STDIN_WRITE,
          {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 1111, v1: 200000, v2: packSceneLuma(SCENE_TAGS.CARD_WAKING)},
          2050 + i * 200
        );
      }
      for (let i = 0; i < 4; i++) {
        rec.emit(
          TRACE_EVENTS.ENC_STDIN_WRITE,
          {
            camId: 0,
            flags: TRACE_FLAGS.OK,
            corrId: 2,
            v0: 2222,
            v1: 200000,
            v2: packSceneLuma(SCENE_TAGS.SNAPSHOT_FALLBACK),
          },
          2900 + i * 200
        );
      }
      // Static live scene: identical hash 3333 for 400ms, backed by fresh DEC_FRAME_OUT every 67ms (<250ms).
      for (let i = 0; i < 7; i++) {
        const t = 4000 + i * 67;
        rec.emit(
          TRACE_EVENTS.DEC_FRAME_OUT,
          {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 3333, v1: 120, v2: 67000, v3: 3},
          t
        );
        rec.emit(
          TRACE_EVENTS.ENC_STDIN_WRITE,
          {
            camId: 0,
            flags: TRACE_FLAGS.OK | TRACE_FLAGS.BACKPRESSURED,
            corrId: 2,
            v0: 3333,
            v1: 67000,
            v2: packSceneLuma(SCENE_TAGS.RAW_LIVE),
          },
          t + 5
        );
      }
      // Transient 12ms drain (must NOT trigger H6), 40ms tick jitter (must NOT trigger H5),
      // 30ms GC at 4600 far from the 300ms write gap at 5200..5500 (must NOT trigger H5).
      rec.emit(TRACE_EVENTS.ENC_STDIN_DRAIN, {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 12000}, 4450);
      rec.emit(TRACE_EVENTS.TICK_VIDEO, {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 40000}, 4500);
      rec.emit(TRACE_EVENTS.V8_GC, {camId: 255, flags: TRACE_FLAGS.ANOMALY, corrId: 0, v0: 30000, v1: 2, v2: 0}, 4600);
      rec.emit(
        TRACE_EVENTS.HTTP_SERVER_REQ,
        {camId: 255, flags: TRACE_FLAGS.OK, corrId: 0, v0: HTTP_TRACE_ROUTES.STATUS, v1: 2000, v2: 1, v3: 200},
        5300
      );
      rec.emit(
        TRACE_EVENTS.ENC_STDIN_WRITE,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 3334, v1: 67000, v2: packSceneLuma(SCENE_TAGS.RAW_LIVE)},
        5200
      );
      rec.emit(
        TRACE_EVENTS.ENC_STDIN_WRITE,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 3335, v1: 300000, v2: packSceneLuma(SCENE_TAGS.RAW_LIVE)},
        5500
      );
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {
          camId: 0,
          flags: TRACE_FLAGS.OK,
          corrId: 2,
          v0: FSM_KINDS.SESSION,
          v1: SESSION_STREAMING_LIVE,
          v2: SESSION_IDLE,
        },
        5600
      );

      // Session 3: genuine live freeze (no DEC_FRAME_OUT during 400ms repeat) -> H1,
      // >=20ms GC within 250ms of >250ms write gap -> H5, and 60ms ENC_STDIN_DRAIN -> H6.
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 3, v0: FSM_KINDS.SESSION, v1: SESSION_IDLE, v2: SESSION_WAKING_RTSP},
        6000
      );
      rec.emit(
        TRACE_EVENTS.DEC_FRAME_OUT,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 3, v0: 5555, v1: 120, v2: 0, v3: 3},
        6050
      );
      for (let i = 0; i < 7; i++) {
        rec.emit(
          TRACE_EVENTS.ENC_STDIN_WRITE,
          {camId: 0, flags: TRACE_FLAGS.OK, corrId: 3, v0: 5555, v1: 67000, v2: packSceneLuma(SCENE_TAGS.RAW_LIVE)},
          6060 + i * 67
        );
      }
      rec.emit(
        TRACE_EVENTS.ENC_STDIN_WRITE,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 3, v0: 5556, v1: 320000, v2: packSceneLuma(SCENE_TAGS.RAW_LIVE)},
        6782
      );
      rec.emit(TRACE_EVENTS.V8_GC, {camId: 255, flags: TRACE_FLAGS.ANOMALY, corrId: 0, v0: 25000, v1: 2, v2: 0}, 6700);
      rec.emit(
        TRACE_EVENTS.ENC_STDIN_DRAIN,
        {camId: 0, flags: TRACE_FLAGS.OK | TRACE_FLAGS.ANOMALY, corrId: 3, v0: 60000},
        6800
      );
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {
          camId: 0,
          flags: TRACE_FLAGS.OK,
          corrId: 3,
          v0: FSM_KINDS.SESSION,
          v1: SESSION_STREAMING_LIVE,
          v2: SESSION_IDLE,
        },
        6900
      );

      // Session 4: >50ms tick jitter alone triggers H5 even without a write gap.
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 4, v0: FSM_KINDS.SESSION, v1: SESSION_IDLE, v2: SESSION_WAKING_RTSP},
        7000
      );
      rec.emit(TRACE_EVENTS.TICK_VIDEO, {camId: 0, flags: TRACE_FLAGS.OK, corrId: 4, v0: 55000}, 7100);
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {
          camId: 0,
          flags: TRACE_FLAGS.OK,
          corrId: 4,
          v0: FSM_KINDS.SESSION,
          v1: SESSION_STREAMING_LIVE,
          v2: SESSION_IDLE,
        },
        7200
      );
      await rec.close();

      const out = createCaptureStream();
      const err = createCaptureStream();
      assert.equal(traceTool.runCli(['inspect', traceDir, '--json'], {stdout: out.stream, stderr: err.stream}), 0);
      const report = JSON.parse(out.getText());
      const idsFor = (/** @type {number} */ sid) => {
        const s = report.sessions.find((/** @type {{sessionId: number}} */ item) => item.sessionId === sid);
        assert.ok(s);
        return s.hypotheses.map((/** @type {{id: string}} */ h) => h.id);
      };

      assert.equal(idsFor(1).includes('H1'), false);
      assert.deepEqual(idsFor(2), []);
      assert.equal(idsFor(3).includes('H1'), true);
      assert.equal(idsFor(3).includes('H5'), true);
      assert.equal(idsFor(3).includes('H6'), true);
      assert.equal(idsFor(4).includes('H5'), true);
    }
  );

  it(
    'computes session dup/drop deltas, filters queue-lagged static runs, ' +
      'and tolerates 7.5 fps DEC_PROGRESS cadence',
    async () => {
      // Verify: (1) encDupFrames/encDropFrames sum per-session monotonic deltas rather than inheriting idle CFR dups;
      // (2) isStaticSourceHashRun recognizes queue-delayed (300-1200ms FIFO lag) static source runs while still
      // flagging real freezes; (3) 7.5 fps (133.3ms/frame) DEC_PROGRESS does not trigger false H4 PTS jumps.
      const traceDir = makeTmpTraceDir('ebtr-rt68-calib-');
      const rec = createFlightRecorder({
        traceDir,
        mode: 'full',
        maxMb: 4,
        cameras: [{name: 'cam_calib', mode: 'rtsp'}],
      });
      await rec.open();

      const packDupDrop = (/** @type {number} */ dup, /** @type {number} */ drop) => ((dup << 16) | drop) >>> 0;

      // Session 1: persistent encoder already accumulated 6000 idle CFR dups before session started;
      // during the session, dup stays 6000 (delta 0) -> 0 dupFrames; 8 identical frames decoded at t=1000..1120
      // are drained from FIFO 400ms later at t=1400..1869 (span 469ms > 250ms) -> static source, NO H1;
      // DEC_PROGRESS reports 4 frames over 533ms (133.3ms/frame = 7.5 fps) -> NO H4.
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: FSM_KINDS.SESSION, v1: SESSION_IDLE, v2: SESSION_WAKING_RTSP},
        950
      );
      rec.emit(
        TRACE_EVENTS.ENC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: packDupDrop(6000, 0), v0: 9000, v1: 600000, v2: 100, v3: 0},
        1000
      );
      rec.emit(
        TRACE_EVENTS.DEC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: 10, v1: 667, v2: 0, v3: 3},
        1000
      );
      rec.emit(
        TRACE_EVENTS.DEC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: 14, v1: 1200, v2: 0, v3: 3},
        1533
      );
      for (let i = 0; i < 8; i++) {
        rec.emit(
          TRACE_EVENTS.DEC_FRAME_OUT,
          {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: 0x4e994efe | 0, v1: 130, v2: 16000, v3: 3},
          1000 + i * 16
        );
      }
      for (let i = 0; i < 8; i++) {
        rec.emit(
          TRACE_EVENTS.ENC_STDIN_WRITE,
          {
            camId: 0,
            flags: TRACE_FLAGS.OK,
            corrId: 1,
            v0: 0x4e994efe | 0,
            v1: 67000,
            v2: packSceneLuma(SCENE_TAGS.LIVE_CARD),
          },
          1400 + i * 67
        );
      }
      rec.emit(
        TRACE_EVENTS.ENC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: packDupDrop(6000, 0), v0: 9015, v1: 601000, v2: 120, v3: 0},
        1950
      );
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {
          camId: 0,
          flags: TRACE_FLAGS.OK,
          corrId: 1,
          v0: FSM_KINDS.SESSION,
          v1: SESSION_STREAMING_LIVE,
          v2: SESSION_IDLE,
        },
        2000
      );

      // Session 2: encoder dup increments 6000 -> 6012 (+12) and drop increments 2 -> 5 (+3);
      // genuine PTS jump (2 frames over 700ms = 350ms/frame) -> H4.
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: FSM_KINDS.SESSION, v1: SESSION_IDLE, v2: SESSION_WAKING_RTSP},
        3000
      );
      rec.emit(
        TRACE_EVENTS.ENC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: packDupDrop(6000, 2), v0: 9100, v1: 606000, v2: 140, v3: 0},
        3050
      );
      rec.emit(
        TRACE_EVENTS.ENC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: packDupDrop(6012, 5), v0: 9115, v1: 607000, v2: 160, v3: 0},
        3550
      );
      rec.emit(
        TRACE_EVENTS.DEC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 1, v1: 0, v2: 0, v3: 3},
        3050
      );
      rec.emit(
        TRACE_EVENTS.DEC_PROGRESS,
        {camId: 0, flags: TRACE_FLAGS.OK, corrId: 2, v0: 3, v1: 700, v2: 0, v3: 3},
        3550
      );
      rec.emit(
        TRACE_EVENTS.FSM_TRANSITION,
        {
          camId: 0,
          flags: TRACE_FLAGS.OK,
          corrId: 2,
          v0: FSM_KINDS.SESSION,
          v1: SESSION_STREAMING_LIVE,
          v2: SESSION_IDLE,
        },
        3600
      );
      await rec.close();

      const out = createCaptureStream();
      const err = createCaptureStream();
      assert.equal(traceTool.runCli(['inspect', traceDir, '--json'], {stdout: out.stream, stderr: err.stream}), 0);
      const report = JSON.parse(out.getText());
      const s1 = report.sessions.find((/** @type {{sessionId: number}} */ item) => item.sessionId === 1);
      const s2 = report.sessions.find((/** @type {{sessionId: number}} */ item) => item.sessionId === 2);
      assert.ok(s1 && s2);

      assert.equal(s1.clocks.encMuxOutTime.dupFrames, 0, 'Session 1 must ignore pre-session idle CFR dup counter');
      assert.equal(s1.clocks.encMuxOutTime.dropFrames, 0);
      assert.equal(s1.clocks.encWriteMono.freezeRuns, 0, 'Queue-delayed static source run must not count as a freeze');
      assert.equal(s1.clocks.sourcePts.ptsJumpCount, 0, '7.5 fps (133.3ms/frame) cadence must not trigger H4 PTS jump');
      assert.deepEqual(s1.hypotheses, []);

      assert.equal(s2.clocks.encMuxOutTime.dupFrames, 12, 'Session 2 must report exact per-session dup delta (12)');
      assert.equal(s2.clocks.encMuxOutTime.dropFrames, 3, 'Session 2 must report exact per-session drop delta (3)');
      assert.equal(s2.clocks.sourcePts.ptsJumpCount, 1, 'Genuine 350ms/frame PTS jump must still trigger H4');
      assert.equal(
        s2.hypotheses.some((/** @type {{id: string}} */ h) => h.id === 'H4'),
        true
      );
    }
  );

  it('classifies /api/masks and /ui/masks as HTTP_TRACE_ROUTES.MASKS and gates H2 on backfill mode', async () => {
    // Verify: /api/masks* and /ui/masks* classify as HTTP_TRACE_ROUTES.MASKS -> probe kind 'http_masks',
    // and H2 backfill overdue 17ms flush attribution is gated strictly on bucket.mode === 'backfill'.
    assert.equal(typeof HTTP_TRACE_ROUTES.MASKS, 'number');
    assert.notEqual(HTTP_TRACE_ROUTES.MASKS, HTTP_TRACE_ROUTES.OTHER);

    // 1. Live HTTP server probe classifies /api/masks, /api/masks/:cam/snapshot.jpg, /ui/masks as MASKS
    const routeDir = makeTmpTraceDir('ebtr-mask-routes-');
    let fakePerfNow = 1000;
    await initTraceSession([], {
      traceDir: routeDir,
      mode: 'full',
      maxMb: 4,
      redact: 'default',
      probeOpts: {
        nowPerf: () => fakePerfNow,
      },
    });
    const maskUrls = [
      '/api/masks',
      '/api/masks/nursery_cam/snapshot.jpg?t=123',
      '/api/masks/nursery_cam/probe',
      '/ui/masks',
      '/ui/masks/',
    ];
    for (const url of maskUrls) {
      const reqObj = {url, headers: {'user-agent': 'MaskUI/1.0'}};
      const resObj = Object.assign(new EventEmitter(), {statusCode: 200});
      diagnosticsChannel.channel('http.server.request.start').publish({request: reqObj, response: resObj});
      fakePerfNow += 12;
      resObj.emit('finish');
      fakePerfNow += 5;
    }
    await closeTraceSession();

    const parsedRoutes = parseEbtrFile(path.join(routeDir, 'trace-0.ebtr'));
    const httpRecs = parsedRoutes.records.filter((r) => r.eventId === TRACE_EVENTS.HTTP_SERVER_REQ);
    assert.equal(httpRecs.length, maskUrls.length);
    for (const rec of httpRecs) {
      assert.equal(rec.v0, HTTP_TRACE_ROUTES.MASKS, 'expected MASKS route code, got ' + String(rec.v0));
    }

    // 2. trace-tool maps MASKS probes to 'http_masks' and gates H2 on bucket.mode === 'backfill'
    const h2Dir = makeTmpTraceDir('ebtr-h2-mode-gate-');
    const rec = createFlightRecorder({
      traceDir: h2Dir,
      mode: 'full',
      maxMb: 4,
      redact: 'default',
      cameras: [
        {name: 'live_rtsp_cam', mode: 'rtsp'},
        {name: 'bf_doorbell', mode: 'backfill'},
      ],
    });
    await rec.open();

    // Session 1 (mode='rtsp'): 3 consecutive <18.5ms writes (wake/clean-snapshot bursts) + MASKS HTTP probe -> NO H2
    rec.emit(
      TRACE_EVENTS.FSM_TRANSITION,
      {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: FSM_KINDS.SESSION, v1: SESSION_IDLE, v2: SESSION_WAKING_RTSP},
      1000
    );
    rec.emit(
      TRACE_EVENTS.HTTP_SERVER_REQ,
      {camId: 255, flags: TRACE_FLAGS.OK, corrId: 0, v0: HTTP_TRACE_ROUTES.MASKS, v1: 62000, v2: 1, v3: 200},
      1010
    );
    for (let i = 0; i < 4; i++) {
      rec.emit(
        TRACE_EVENTS.ENC_STDIN_WRITE,
        {
          camId: 0,
          flags: TRACE_FLAGS.OK,
          corrId: 1,
          v0: 100 + i,
          v1: 15000,
          v2: packSceneLuma(SCENE_TAGS.RAW_LIVE),
        },
        1020 + i * 15
      );
    }
    rec.emit(
      TRACE_EVENTS.FSM_TRANSITION,
      {camId: 0, flags: TRACE_FLAGS.OK, corrId: 1, v0: FSM_KINDS.SESSION, v1: SESSION_STREAMING_LIVE, v2: SESSION_IDLE},
      1200
    );

    // Session 2 (mode='backfill'): 3 consecutive <18.5ms writes -> MUST still emit H2
    rec.emit(
      TRACE_EVENTS.FSM_TRANSITION,
      {
        camId: 1,
        flags: TRACE_FLAGS.OK,
        corrId: 2,
        v0: FSM_KINDS.SESSION,
        v1: SESSION_IDLE,
        v2: SESSION_HANDSHAKING_BF,
      },
      2000
    );
    rec.emit(
      TRACE_EVENTS.FSM_TRANSITION,
      {
        camId: 1,
        flags: TRACE_FLAGS.OK,
        corrId: 2,
        v0: FSM_KINDS.SESSION,
        v1: SESSION_HANDSHAKING_BF,
        v2: SESSION_PLAYING_BF,
      },
      2010
    );
    for (let i = 0; i < 4; i++) {
      rec.emit(
        TRACE_EVENTS.ENC_STDIN_WRITE,
        {
          camId: 1,
          flags: TRACE_FLAGS.OK,
          corrId: 2,
          v0: 200 + i,
          v1: 17000,
          v2: packSceneLuma(SCENE_TAGS.RAW_LIVE),
        },
        2020 + i * 17
      );
    }
    rec.emit(
      TRACE_EVENTS.FSM_TRANSITION,
      {camId: 1, flags: TRACE_FLAGS.OK, corrId: 2, v0: FSM_KINDS.SESSION, v1: SESSION_PLAYING_BF, v2: SESSION_IDLE},
      2200
    );
    await rec.close();

    const inspectOut = createCaptureStream();
    const inspectErr = createCaptureStream();
    assert.equal(
      traceTool.runCli(['inspect', h2Dir, '--json'], {stdout: inspectOut.stream, stderr: inspectErr.stream}),
      0
    );
    const report = JSON.parse(inspectOut.getText());
    const rtspSession = report.sessions.find((/** @type {{cameraId: number}} */ s) => s.cameraId === 0);
    const bfSession = report.sessions.find((/** @type {{cameraId: number}} */ s) => s.cameraId === 1);
    assert.ok(rtspSession && bfSession);
    assert.equal(rtspSession.mode, 'rtsp');
    assert.equal(
      rtspSession.hypotheses.some((/** @type {{id: string}} */ h) => h.id === 'H2'),
      false,
      'RTSP session with <18.5ms write intervals must not emit backfill-only H2 hypothesis'
    );
    assert.equal(bfSession.mode, 'backfill');
    assert.equal(
      bfSession.hypotheses.some((/** @type {{id: string}} */ h) => h.id === 'H2'),
      true,
      'Backfill session with >=2 <18.5ms writes must still emit H2 hypothesis'
    );

    const extractOut = createCaptureStream();
    const extractErr = createCaptureStream();
    assert.equal(
      traceTool.runCli(['extract', h2Dir, '--out', '-'], {stdout: extractOut.stream, stderr: extractErr.stream}),
      0
    );
    const bundle = JSON.parse(extractOut.getText());
    const rtspExtracted = bundle.sessions.find((/** @type {{camera: string}} */ s) => s.camera === 'cam_0');
    assert.ok(rtspExtracted);
    assert.equal(
      rtspExtracted.probes.some((/** @type {{kind: string}} */ p) => p.kind === 'http_masks'),
      true,
      'Extracted probes must classify HTTP_TRACE_ROUTES.MASKS as http_masks'
    );
  });

  it('records optional eufyAdapter in .ebtr headers and tolerates unset or invalid env values', async () => {
    const readHeader = (/** @type {string} */ dir) => {
      const buf = fs.readFileSync(path.join(dir, 'trace-0.ebtr'));
      const jsonLen = buf.readUInt32LE(8);
      return JSON.parse(buf.subarray(12, 12 + jsonLen).toString('utf8'));
    };
    const origAdapter = process.env.BRIDGE_EUFY_ADAPTER;
    try {
      const sdkDir = makeTmpTraceDir('trace-adapter-sdk-');
      await initTraceSession([], {traceDir: sdkDir, autoProbes: false, eufyAdapter: 'eufy-sdk'});
      await closeTraceSession();
      assert.equal(readHeader(sdkDir).eufyAdapter, 'eufy-sdk');

      const wsDir = makeTmpTraceDir('trace-adapter-ws-');
      await initTraceSession([], {traceDir: wsDir, autoProbes: false, eufyAdapter: 'eufy-ws'});
      await closeTraceSession();
      assert.equal(readHeader(wsDir).eufyAdapter, 'eufy-ws');

      const nullDir = makeTmpTraceDir('trace-adapter-null-');
      await initTraceSession([], {traceDir: nullDir, autoProbes: false, eufyAdapter: null});
      await closeTraceSession();
      assert.equal('eufyAdapter' in readHeader(nullDir), false);

      const envDir = makeTmpTraceDir('trace-adapter-env-');
      process.env.BRIDGE_EUFY_ADAPTER = 'eufy-sdk';
      await initTraceSession([], {traceDir: envDir, autoProbes: false});
      await closeTraceSession();
      assert.equal(readHeader(envDir).eufyAdapter, 'eufy-sdk');

      const badEnvDir = makeTmpTraceDir('trace-adapter-bad-');
      process.env.BRIDGE_EUFY_ADAPTER = 'bogus';
      await initTraceSession([], {traceDir: badEnvDir, autoProbes: false});
      await closeTraceSession();
      assert.equal('eufyAdapter' in readHeader(badEnvDir), false);
    } finally {
      if (origAdapter === undefined) {
        delete process.env.BRIDGE_EUFY_ADAPTER;
      } else {
        process.env.BRIDGE_EUFY_ADAPTER = origAdapter;
      }
    }
  });
});
