// Verify: Real loopback HTTP server + EufySdkPlatform + real FFmpeg p2p-decoder live Annex-B/ADTS
// streams and spooled MP4 backfill demuxing (H.264+AAC and silent H.264) with clean reaping.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Integration test IT-07: real loopback HTTP server and FFmpeg eufy-sdk live stream + MP4 backfill demuxing
 * (src/adapters/eufy/eufy-sdk/).
 */
'use strict';

const {execFileSync, spawn} = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {afterEach, describe, it} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {AUDIO} = require('../../src/infra/config');
const {Camera} = require('../../src/domain/camera');
const {renderCameraCards} = require('../../src/overlay/card-renderer');
const {configureDecoderHooks, onAudio, onVideo, flushDecoderInput, stopDecoder} = require('../../src/media/decoder');
const {EufySdkPlatform} = require('../../src/adapters/eufy/eufy-sdk');

const SERIAL = 'SN0000000707';

/**
 * Polls `predicate` until true or timeout expires without fixed test sleeps.
 *
 * @param {() => boolean} predicate - Completion condition.
 * @param {number} [timeoutMs=15000] - Maximum wait in milliseconds.
 * @returns {Promise<boolean>}
 */
async function waitUntil(predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await delay(25);
  }
  return predicate();
}

/**
 * Generates real H.264 Annex-B, ADTS AAC, H.264+AAC MP4, and silent H.264 MP4 fixtures via `ffmpeg`.
 *
 * @param {string} dir - Temporary fixture directory.
 */
function generateFixtures(dir) {
  const h264Path = path.join(dir, 'live.h264');
  const aacPath = path.join(dir, 'live.aac');
  const clipPath = path.join(dir, 'clip.mp4');
  const silentPath = path.join(dir, 'silent.mp4');

  execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x240:rate=15:duration=1',
    '-threads',
    '1',
    '-pix_fmt',
    'yuv420p',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-tune',
    'zerolatency',
    '-g',
    '15',
    '-bf',
    '0',
    '-f',
    'h264',
    h264Path,
  ]);
  execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=1',
    '-c:a',
    'aac',
    '-b:a',
    '32k',
    '-ar',
    '16000',
    '-ac',
    '1',
    '-f',
    'adts',
    aacPath,
  ]);
  execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x240:rate=15:duration=0.8',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=520:duration=0.8',
    '-threads',
    '1',
    '-pix_fmt',
    'yuv420p',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-g',
    '15',
    '-c:a',
    'aac',
    '-b:a',
    '32k',
    '-ar',
    '16000',
    '-ac',
    '1',
    '-shortest',
    clipPath,
  ]);
  execFileSync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x240:rate=15:duration=0.8',
    '-threads',
    '1',
    '-pix_fmt',
    'yuv420p',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-g',
    '15',
    silentPath,
  ]);
  return {
    h264Buf: fs.readFileSync(h264Path),
    aacBuf: fs.readFileSync(aacPath),
    clipBuf: fs.readFileSync(clipPath),
    silentBuf: fs.readFileSync(silentPath),
  };
}

/**
 * Starts a loopback `127.0.0.1:0` HTTP server simulating `ha-eufy-sdk-bridge` media endpoints.
 *
 * @param {ReturnType<typeof generateFixtures>} fixtures - Pre-generated media buffers.
 */
async function startLoopbackSdkServer(fixtures) {
  const recordings = Object.freeze([
    {name: 'clip.mp4', cipherId: 0, start: 1_766_400_000_000, end: 1_766_400_001_000, frames: 12, trigger: 1},
    {name: 'silent.mp4', cipherId: 0, start: 1_766_400_010_000, end: 1_766_400_011_000, frames: 12, trigger: 1},
  ]);
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/stream/' + SERIAL) {
      res.writeHead(200, {'content-type': 'video/h264'});
      res.write(fixtures.h264Buf);
      // Keep live socket open until client cancels on stopLiveStream().
      return;
    }
    if (pathname === '/audio/' + SERIAL) {
      res.writeHead(200, {'content-type': 'audio/aac'});
      res.write(fixtures.aacBuf);
      return;
    }
    if (pathname === '/recordings/' + SERIAL) {
      const payload = JSON.stringify({recordings});
      res.writeHead(200, {'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload))});
      res.end(payload);
      return;
    }
    if (pathname === '/recording/' + SERIAL + '/clip.mp4') {
      res.writeHead(200, {'content-type': 'video/mp4', 'content-length': String(fixtures.clipBuf.length)});
      res.end(fixtures.clipBuf);
      return;
    }
    if (pathname === '/recording/' + SERIAL + '/silent.mp4') {
      res.writeHead(200, {'content-type': 'video/mp4', 'content-length': String(fixtures.silentBuf.length)});
      res.end(fixtures.silentBuf);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const httpBaseUrl = 'http://127.0.0.1:' + String(addr.port);
  return {server, httpBaseUrl};
}

describe('IT-07: Loopback HTTP & FFmpeg eufy-sdk live stream and MP4 backfill demux', () => {
  afterEach(() => {
    configureDecoderHooks({spawn: null});
  });

  it('IT-07: Loopback HTTP eufy-sdk Live Stream & MP4 Backfill Demux (src/adapters/eufy/eufy-sdk/)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eufy-it07-'));
    const beforeSpoolDirs = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('eufy-sdk-rec-')));
    /** @type {EufySdkPlatform|null} */
    let platformRef = null;
    /** @type {Camera|null} */
    let camRef = null;
    const fixtures = generateFixtures(tmpDir);
    const {server, httpBaseUrl} = await startLoopbackSdkServer(fixtures);
    try {
      /** @type {import('node:child_process').ChildProcess[]} */
      const spawnedChildren = [];
      configureDecoderHooks({
        spawn: /** @type {typeof spawn} */ (
          (
            /** @type {string} */ cmd,
            /** @type {readonly string[]} */ args,
            /** @type {import('node:child_process').SpawnOptions} */ opts
          ) => {
            const child = spawn(cmd, args, opts);
            spawnedChildren.push(child);
            return child;
          }
        ),
      });

      const cam = new Camera(
        {serial: SERIAL, name: 'it07_sdk_cam', mode: 'backfill', startup_snapshot: false},
        {frame: null, lastSeen: ''},
        renderCameraCards
      );
      camRef = cam;
      let decodedFrames = 0;
      let decodedPcmBytes = 0;
      const origRecordFrame = cam.recordDecodedFrame.bind(cam);
      const origBufferLive = cam.bufferLiveFrame.bind(cam);
      const origAcceptBackfill = cam.acceptBackfillDecodedFrame.bind(cam);
      cam.recordDecodedFrame = function (frame, last, opts) {
        decodedFrames += 1;
        return origRecordFrame(frame, last, opts);
      };
      cam.bufferLiveFrame = function (rawBuf, now) {
        decodedFrames += 1;
        return origBufferLive(rawBuf, now);
      };
      cam.acceptBackfillDecodedFrame = function () {
        const accepted = origAcceptBackfill();
        if (accepted) {
          decodedFrames += 1;
        }
        return accepted;
      };
      const origAppendAudio = cam.appendAudioChunk.bind(cam);
      cam.appendAudioChunk = function (chunk, maxLive, maxDownload) {
        decodedPcmBytes += chunk.length;
        return origAppendAudio(chunk, maxLive, maxDownload);
      };

      const fakeSession = {
        isReady: () => true,
        isInitialTelemetryLoaded: () => true,
        isSettledForEvents: () => true,
        canRunStartupProbeNow: () => false,
        getHttpBaseUrl: () => httpBaseUrl,
        connect: () => {},
        stop: () => {},
        markInitialTelemetryLoaded: () => {},
        call: async (/** @type {string} */ cmd) =>
          cmd === 'stream.start' ? {ok: true, response: {videoCodec: 'H264'}} : {ok: true, response: {}},
        fetchRecordings: async () => {
          const resp = await fetch(httpBaseUrl + '/recordings/' + SERIAL);
          const data = /** @type {{ recordings: Array<{ name: string, cipherId: number, start: number }> }} */ (
            await resp.json()
          );
          return {
            ok: true,
            status: resp.status,
            records: data.recordings.map((r) => ({storagePath: r.name, cipherId: r.cipherId, clipMs: r.start})),
          };
        },
      };

      /** @type {Array<Record<string, unknown>>} */
      const queryEvents = [];
      /** @type {unknown[]} */
      const downloadErrors = [];
      /** @type {Array<() => void>} */
      const finishWaiters = [];
      const waitNextFinish = () =>
        new Promise((resolve) => {
          finishWaiters.push(() => resolve(undefined));
        });

      const platform = new EufySdkPlatform({
        cams: [cam],
        session: /** @type {any} */ (fakeSession),
        audioEnabled: AUDIO,
        onDatabaseQueryResult: (ev) => queryEvents.push(ev),
        onVideoChunk: (c, chunk, metadata) => {
          onVideo(c, {buffer: Buffer.from(chunk), metadata});
        },
        onAudioChunk: (c, chunk) => {
          onAudio(c, {buffer: Buffer.from(chunk)});
        },
        onDownloadStarted: (c) => {
          c.getSession().markP2pStreamReady(Date.now(), false);
        },
        onDownloadVideoChunk: (c, chunk, _rec, metadata) => {
          onVideo(c, {buffer: Buffer.from(chunk), metadata});
        },
        onDownloadAudioChunk: (c, chunk) => {
          onAudio(c, {buffer: Buffer.from(chunk)});
        },
        onDownloadFinished: () => {
          const w = finishWaiters.shift();
          if (w) w();
        },
        onDownloadError: (_c, err) => {
          downloadErrors.push(err);
          const w = finishWaiters.shift();
          if (w) w();
        },
      });
      platformRef = platform;

      // 1. Live HTTP Annex-B video + ADTS AAC audio through real p2p-decoder FFmpeg.
      cam.beginSession('p2p', Date.now(), true);
      const liveAttempt = cam.getSession().captureAttempt();
      const liveRes = await platform.startLiveStream(cam, liveAttempt);
      assert.deepEqual(liveRes, {ok: true});
      const liveOk = await waitUntil(() => decodedFrames >= 5 && (!AUDIO || decodedPcmBytes > 0));
      assert.equal(liveOk, true, 'expected decoded live frames=' + decodedFrames + ' pcm=' + decodedPcmBytes);
      await platform.stopLiveStream(cam, 'it07-live-done');
      await stopDecoder(cam);
      cam.endSession(Date.now(), {hadVideo: true, closedMode: 'p2p'});
      assert.equal(
        await waitUntil(() => spawnedChildren.every((p) => p.exitCode !== null || p.signalCode !== null)),
        true
      );

      // 2. Query recordings and demux H.264+AAC MP4 clip.mp4 through real p2p-decoder FFmpeg.
      const qRes = await platform.queryRecordings(cam, {startDate: '20261221', endDate: '20261222'}, true);
      assert.deepEqual(qRes, {ok: true});
      const parsed = platform.parseDatabaseQueryEvent(queryEvents[0]);
      assert.equal(parsed.matches.length, 2);

      decodedFrames = 0;
      decodedPcmBytes = 0;
      cam.beginBackfillDownload(
        {
          storagePath: parsed.matches[0].record.storagePath,
          cipherId: 0,
          clipMs: parsed.matches[0].record.clipMs,
          event: 'motion detected',
          personName: '',
          reason: 'motion detected',
        },
        Date.now()
      );
      const clipDone = waitNextFinish();
      assert.deepEqual(await platform.startDownload(cam, parsed.matches[0].record), {ok: true});
      await clipDone;
      flushDecoderInput(cam);
      const clipOk = await waitUntil(() => decodedFrames >= 5 && (!AUDIO || decodedPcmBytes > 0));
      assert.equal(clipOk, true, 'expected demuxed clip frames=' + decodedFrames + ' pcm=' + decodedPcmBytes);
      assert.deepEqual(downloadErrors, []);
      await stopDecoder(cam);
      cam.endSession(Date.now(), {hadVideo: true, closedMode: 'download'});

      // 3. Demux silent.mp4 (no audio track) cleanly.
      decodedFrames = 0;
      decodedPcmBytes = 0;
      cam.beginBackfillDownload(
        {
          storagePath: parsed.matches[1].record.storagePath,
          cipherId: 0,
          clipMs: parsed.matches[1].record.clipMs,
          event: 'motion detected',
          personName: '',
          reason: 'motion detected',
        },
        Date.now()
      );
      const silentDone = waitNextFinish();
      assert.deepEqual(await platform.startDownload(cam, parsed.matches[1].record), {ok: true});
      await silentDone;
      flushDecoderInput(cam);
      assert.equal(await waitUntil(() => decodedFrames >= 5), true);
      assert.equal(decodedPcmBytes, 0);
      assert.deepEqual(downloadErrors, []);
      await stopDecoder(cam);
      cam.endSession(Date.now(), {hadVideo: true, closedMode: 'download'});

      assert.equal(
        await waitUntil(() => spawnedChildren.every((p) => p.exitCode !== null || p.signalCode !== null)),
        true
      );
      const leftover = fs
        .readdirSync(os.tmpdir())
        .filter((n) => n.startsWith('eufy-sdk-rec-') && !beforeSpoolDirs.has(n));
      assert.deepEqual(leftover, []);
    } finally {
      if (typeof platformRef !== 'undefined' && platformRef) {
        await platformRef.stop();
      }
      if (typeof camRef !== 'undefined' && camRef) {
        await stopDecoder(camRef);
      }
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve(undefined)));
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });
});
