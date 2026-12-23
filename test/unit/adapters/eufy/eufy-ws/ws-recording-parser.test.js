// Verify: HomeBase database record parsing and RecordingRecord normalization
// in src/adapters/eufy/eufy-ws/ws-recording-parser.js.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for HomeBase database record parsing and canonical RecordingRecord conversion
 * (src/adapters/eufy/eufy-ws/ws-recording-parser.js).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

const {
  RECORD_KEY_SPECS,
  extractDatabaseRecordCandidate,
  parseDatabaseQueryEvent,
  toRecordingRecord,
} = require('../../../../../src/adapters/eufy/eufy-ws/ws-recording-parser');

describe('Eufy WS Recording Parser (src/adapters/eufy/eufy-ws/ws-recording-parser.js)', () => {
  it('Verify: extracts candidates from storage_path, crop_local_path, and thumb_path via RECORD_KEY_SPECS', () => {
    assert.equal(typeof RECORD_KEY_SPECS, 'object');
    assert.equal(Object.isFrozen(RECORD_KEY_SPECS), true);
    assert.deepEqual(RECORD_KEY_SPECS, {
      DEVICE_SN: ['device_sn', 'deviceSN', 'deviceSerial', 'serialNumber'],
      STORAGE_PATH: ['storage_path', 'storagePath', 'local_path', 'localPath'],
      CROP_PATH: ['crop_local_path', 'cropLocalPath', 'thumb_path'],
      CIPHER_ID: ['cipher_id', 'cipherId'],
      START_TIME: ['start_time', 'startTime', 'create_time', 'createTime'],
    });
    for (const tuple of Object.values(RECORD_KEY_SPECS)) {
      assert.equal(Object.isFrozen(tuple), true);
    }

    assert.equal(extractDatabaseRecordCandidate(null), null);
    assert.equal(extractDatabaseRecordCandidate({device_sn: 'T8214T2222222222'}), null);

    const directCandidate = extractDatabaseRecordCandidate({
      device_sn: 'T8214T2222222222',
      storage_path: '/media/mmcblk0p1/video/20261105200709.zxvideo',
      video_type: 1,
      cipher_id: 7,
      start_time: '2026-11-05T20:07:09Z',
    });
    assert.deepEqual(directCandidate, {
      devSn: 'T8214T2222222222',
      storagePath: '/media/mmcblk0p1/video/20261105200709.zxvideo',
      cipherId: 7,
      clipMs: Date.parse('2026-11-05T20:07:09Z'),
    });
    assert.deepEqual(toRecordingRecord(directCandidate), {
      storagePath: '/media/mmcblk0p1/video/20261105200709.zxvideo',
      cipherId: 7,
      clipMs: Date.parse('2026-11-05T20:07:09Z'),
    });
    assert.equal(Object.isFrozen(toRecordingRecord(directCandidate)), true);

    const cropCandidate = extractDatabaseRecordCandidate({
      serialNumber: 'T8214T2222222222',
      crop_local_path: '/zx/hdd_data0/Camera02/202611/20261105200709/pic20261105200709.jpg',
      cipherId: 0,
      create_time: '2026-11-05T20:07:09Z',
    });
    assert.equal(cropCandidate?.storagePath, '/zx/hdd_data0/Camera02/202611/20261105200709/20261105200709.zxvideo');

    const nestedLocal = extractDatabaseRecordCandidate({
      record: {
        deviceSerial: 'SN0000000520',
        localPath: '/media/mmcblk0p1/video/20261105200709.zxvideo',
        cipherId: 12,
        createTime: '2026-11-05T20:07:09Z',
      },
    });
    assert.deepEqual(nestedLocal, {
      devSn: 'SN0000000520',
      storagePath: '/media/mmcblk0p1/video/20261105200709.zxvideo',
      cipherId: 12,
      clipMs: Date.parse('2026-11-05T20:07:09Z'),
    });

    const thumbSynth = extractDatabaseRecordCandidate({
      deviceSN: 'SN0000000521',
      thumb_path: '/zx/hdd_data0/Camera01/202611/20261105211500/thumb.jpg',
      startTime: '2026-11-05T21:15:00Z',
    });
    assert.deepEqual(thumbSynth, {
      devSn: 'SN0000000521',
      storagePath: '/zx/hdd_data0/Camera01/202611/20261105211500/20261105211500.zxvideo',
      cipherId: 0,
      clipMs: Date.parse('2026-11-05T21:15:00Z'),
    });
  });

  it('Verify: parses ISO, epoch, and path-only clip timestamps across TZ values and sorts newest-first', () => {
    const tTrigger = Date.parse('2026-11-05T20:07:09Z');
    const prevTz = process.env.TZ;
    try {
      process.env.TZ = 'UTC';
      const utcIso = extractDatabaseRecordCandidate({
        device_sn: 'SN0000000001',
        storage_path: '/media/mmcblk0p1/video/20261105200709.zxvideo',
        start_time: '2026-11-05T20:07:09Z',
      });
      const utcEpochSec = extractDatabaseRecordCandidate({
        device_sn: 'SN0000000001',
        storage_path: '/media/mmcblk0p1/video/epoch_sec.zxvideo',
        start_time: Math.floor(tTrigger / 1000),
      });
      const utcPathOnly = extractDatabaseRecordCandidate({
        device_sn: 'SN0000000001',
        storage_path: '/media/mmcblk0p1/video/20261105200709.zxvideo',
      });
      assert.equal(utcIso?.clipMs, tTrigger);
      assert.equal(utcEpochSec?.clipMs, tTrigger);
      assert.equal(utcPathOnly?.clipMs, tTrigger);

      process.env.TZ = 'America/New_York';
      const nyPathOnly = extractDatabaseRecordCandidate({
        device_sn: 'SN0000000001',
        storage_path: '/media/mmcblk0p1/video/20261105150709.zxvideo',
      });
      const nyEpochStr = extractDatabaseRecordCandidate({
        device_sn: 'SN0000000001',
        storage_path: '/media/mmcblk0p1/video/epoch_sec.zxvideo',
        start_time: String(Math.floor(tTrigger / 1000)),
      });
      assert.equal(nyPathOnly?.clipMs, tTrigger);
      assert.equal(nyEpochStr?.clipMs, tTrigger);
    } finally {
      if (prevTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = prevTz;
      }
    }

    const parsed = parseDatabaseQueryEvent({
      source: 'station',
      event: 'database query local',
      serialNumber: 'T8030P0000000001',
      returnCode: 0,
      data: [
        {device_sn: 'SN1', storage_path: '/a.zxvideo', start_time: '2026-11-05T20:00:00Z', cipher_id: 1},
        {device_sn: 'SN1', storage_path: '/b.zxvideo', start_time: '2026-11-05T20:05:00Z', cipher_id: 2},
      ],
    });
    assert.equal(parsed.eventLog.includes('records=2'), true);
    assert.deepEqual(
      parsed.candidates.map((c) => c.storagePath),
      ['/b.zxvideo', '/a.zxvideo']
    );
  });

  it(
    'Verify: handles ms epochs, invalid/zero timestamps, non-matching crop paths, ' +
      'array records, and incomplete query event rows',
    () => {
      const epochMs = 1762373229123;
      const msNum = extractDatabaseRecordCandidate({
        device_sn: 'SN0000000002',
        storage_path: '/media/ms_num.zxvideo',
        start_time: epochMs,
      });
      const msStr = extractDatabaseRecordCandidate({
        device_sn: 'SN0000000002',
        storage_path: '/media/ms_str.zxvideo',
        start_time: '  1762373229123.4  ',
      });
      assert.equal(msNum?.clipMs, epochMs);
      assert.equal(msStr?.clipMs, epochMs);

      const expectedFallbackMs = new Date(2026, 10, 5, 20, 7, 9).getTime();
      for (const badStart of [0, -5, 'not-a-date', Number.NaN, Number.POSITIVE_INFINITY]) {
        const fallback = extractDatabaseRecordCandidate({
          device_sn: 'SN0000000002',
          storage_path: '/media/20261105200709.zxvideo',
          start_time: badStart,
        });
        assert.equal(fallback?.clipMs, expectedFallbackMs);
      }

      const noTs = extractDatabaseRecordCandidate({
        device_sn: 'SN0000000002',
        storage_path: '/media/no_timestamp_here.zxvideo',
      });
      assert.equal(noTs?.clipMs, 0);

      assert.equal(
        extractDatabaseRecordCandidate({
          device_sn: 'SN0000000002',
          crop_local_path: '/zx/no_date_dir/thumb.jpg',
        }),
        null
      );

      assert.equal(extractDatabaseRecordCandidate([]), null);
      assert.equal(extractDatabaseRecordCandidate({record: []}), null);
      assert.equal(extractDatabaseRecordCandidate(42), null);
      assert.equal(extractDatabaseRecordCandidate('row'), null);

      const nonArray = parseDatabaseQueryEvent({
        source: 'station',
        event: 'database query local',
        data: {not: 'an array'},
      });
      assert.equal(
        nonArray.eventLog,
        'received HomeBase (station) event "database query local" (returnCode=n/a, records=0)'
      );
      assert.deepEqual(nonArray.candidates, []);

      const emptyData = parseDatabaseQueryEvent({
        source: 'station',
        event: 'database query latest',
        serialNumber: 'T8030P0000000002',
        returnCode: 0,
        data: [],
      });
      assert.equal(
        emptyData.eventLog,
        'received HomeBase (T8030P0000000002) event "database query latest" (returnCode=0, records=0)'
      );
      assert.deepEqual(emptyData.candidates, []);

      const filtered = parseDatabaseQueryEvent({
        source: 'station',
        event: 'database query local',
        data: [
          null,
          [],
          {device_sn: 'SN1'},
          {storage_path: '/missing_sn.zxvideo'},
          {device_sn: 'SN1', storage_path: '/old.zxvideo', start_time: '2026-11-05T19:00:00Z'},
          {device_sn: 'SN1', storage_path: '/new.zxvideo', start_time: '2026-11-05T21:00:00Z'},
        ],
      });
      assert.equal(
        filtered.eventLog,
        'received HomeBase (station) event "database query local" (returnCode=n/a, records=6)'
      );
      assert.deepEqual(
        filtered.candidates.map((c) => c.storagePath),
        ['/new.zxvideo', '/old.zxvideo']
      );
    }
  );

  it('Verify: string zero start_time falls back to storagePath timestamp', () => {
    // Exposes V8 Date.parse('0') returning 2000-01-01T00:00:00 local time instead of falling back.
    const expectedFallbackMs = new Date(2026, 10, 5, 20, 7, 9).getTime();
    const fallback = extractDatabaseRecordCandidate({
      device_sn: 'SN0000000002',
      storage_path: '/media/20261105200709.zxvideo',
      start_time: '0',
    });
    assert.equal(fallback?.clipMs, expectedFallbackMs);
  });
});
