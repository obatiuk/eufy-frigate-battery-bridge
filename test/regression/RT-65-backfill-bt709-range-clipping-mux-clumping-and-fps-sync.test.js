// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-65: Backfill Full-Range BT.709 Clipping, Mux Clumping & Source FPS Drift.
 */
'use strict';

const {execFileSync, spawn, spawnSync} = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const {afterEach, describe, it, mock} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const assert = require('node:assert/strict');

const {TEST_TMP_DIR} = require('../helpers/test-env');
const {
  COLOR_BLUE,
  COLOR_GREEN,
  COLOR_GREY,
  COLOR_PURPLE,
  COLOR_RED,
  COLOR_WHITE,
  COLOR_YELLOW,
  FRAME,
  H,
  W,
} = require('../../src/infra/config');
const {Camera} = require('../../src/domain/camera');
const {renderCameraCards} = require('../../src/overlay/card-renderer');
const {
  buildDecodeJpegArgs,
  buildEncodeJpegArgs,
  loadCachedFrame,
  saveCachedFrame,
} = require('../../src/infra/snapshot-cache');
const {blendYuvPixel, fillYuvRect} = require('../../src/overlay/yuv-canvas');
const {
  buildP2pDecoderArgs,
  buildScaleFilter,
  configureDecoderHooks,
  flushDecoderInput,
  handleDecodedP2pFrame,
  onAudio,
  onVideo,
  stopDecoder,
} = require('../../src/media/decoder');
const {
  buildEncoderArgs,
  buildVideoCodecArgs,
  configureEncoderHooks,
  pushFrameToEncoder,
  startEncoder,
  startMediaTickers,
  stopEncoder,
  stopMediaTickers,
} = require('../../src/media/encoder');

const LOOPBACK_HOST = '127.0.0.1';
const RTP_MAGIC = 0x24;
const RTP_MARKER = 0x80;
const RTP_HDR_BYTES = 12;
const INTERLEAVED_HDR_BYTES = 4;
const MAX_BUF_BYTES = 64 * 1024 * 1024;

afterEach(() => {
  stopMediaTickers();
  mock.timers.reset();
  configureDecoderHooks({spawn: null});
  configureEncoderHooks({spawn: null});
});

/**
 * Splits a raw Annex-B HEVC stream (bframes=0) into complete access units.
 *
 * @param {Buffer} buf - Raw Annex-B HEVC bitstream.
 * @returns {Buffer[]}
 */
function splitHevcAccessUnits(buf) {
  /** @type {Array<{ start: number, hdr: number }>} */
  const starts = [];
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      starts.push({start: i, hdr: i + 3});
      i += 2;
    } else if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1) {
      starts.push({start: i, hdr: i + 4});
      i += 3;
    }
  }
  /** @type {Buffer[]} */
  const aus = [];
  let curStart = 0;
  for (let idx = 0; idx < starts.length; idx++) {
    const hdr = starts[idx].hdr;
    const nextStart = idx + 1 < starts.length ? starts[idx + 1].start : buf.length;
    const nalType = (buf[hdr] >>> 1) & 0x3f;
    if (nalType <= 31) {
      aus.push(buf.subarray(curStart, nextStart));
      curStart = nextStart;
    }
  }
  return aus;
}

/**
 * Splits an ADTS AAC buffer into individual ADTS frames.
 *
 * @param {Buffer} buf - Raw ADTS stream.
 * @returns {Buffer[]}
 */
function splitAdtsFrames(buf) {
  /** @type {Buffer[]} */
  const out = [];
  let off = 0;
  while (off + 7 <= buf.length) {
    const len = ((buf[off + 3] & 0x03) << 11) | (buf[off + 4] << 3) | ((buf[off + 5] >> 5) & 0x07);
    if (len < 7 || off + len > buf.length) {
      break;
    }
    out.push(buf.subarray(off, off + len));
    off += len;
  }
  return out;
}

/**
 * Listens a TCP server on 127.0.0.1:0 and resolves its bound port.
 *
 * @param {import('node:net').Server} srv - TCP server.
 * @returns {Promise<number>}
 */
function listenEphemeral(srv) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, LOOPBACK_HOST, () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Expected TCP AddressInfo'));
        return;
      }
      resolve(addr.port);
    });
  });
}

describe('RT-65: Backfill Full-Range BT.709 Clipping, Mux Clumping & Source FPS Drift', () => {
  it('RT-65: preserves full-range BT.709 2K color fidelity and snapshot round-trips without clipping', async (t) => {
    // Regression RT-65 (Part A): Eufy 2K H.265 clips use full-range yuvj420p (pc 0..255, bt709). Previously,
    // buildScaleFilter and withSingleFrameScaledYuvOutput omitted out_color_matrix=bt709:out_range=tv while rawvideo
    // stripped VUI tags, crushing shadows (<16), clipping highlights (>235), and dropping HD RGB PSNR to ~24.4 dB.
    const workDir = fs.mkdtempSync(path.join(TEST_TMP_DIR, 'rt65-color-'));
    t.after(() => fs.rmSync(workDir, {recursive: true, force: true}));

    const srcMp4 = path.join(workDir, 'doorbell_2k_pc_bt709.mp4');
    const outMp4 = path.join(workDir, 'bridge_encoded.mp4');

    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=2048x1536:rate=15:duration=1',
        '-vf',
        'scale=out_color_matrix=bt709:out_range=pc,format=yuvj420p',
        '-color_range',
        'pc',
        '-colorspace',
        'bt709',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-c:v',
        'libx265',
        '-preset',
        'veryfast',
        '-crf',
        '16',
        '-x265-params',
        'bframes=0:range=full:colorprim=bt709:transfer=bt709:colormatrix=bt709:log-level=error',
        srcMp4,
      ],
      {maxBuffer: MAX_BUF_BYTES}
    );

    const annexBHevc = execFileSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        srcMp4,
        '-c:v',
        'copy',
        '-bsf:v',
        'hevc_mp4toannexb',
        '-f',
        'hevc',
        'pipe:1',
      ],
      {maxBuffer: MAX_BUF_BYTES}
    );

    const decArgs = [...buildP2pDecoderArgs('hevc', buildScaleFilter(true))];
    const decOut = spawnSync('ffmpeg', decArgs, {input: annexBHevc, maxBuffer: MAX_BUF_BYTES});
    assert.equal(decOut.status, 0);
    assert.equal(decOut.stdout.length, FRAME * 15);

    // Verify luma plane stays inside limited tv bounds without crushing 0 or clipping 255
    const yPlane = decOut.stdout.subarray(0, W * H);
    let minY = 255;
    let maxY = 0;
    for (let i = 0; i < yPlane.length; i++) {
      if (yPlane[i] < minY) minY = yPlane[i];
      if (yPlane[i] > maxY) maxY = yPlane[i];
    }
    assert.equal(minY >= 14, true, 'Full-range shadows must compress into tv range (>=14), got minY=' + minY);
    assert.equal(maxY <= 240, true, 'Full-range highlights must compress into tv range (<=240), got maxY=' + maxY);

    // Encode through production encoder CLI flags (replacing realtime RTSP mux with MP4 container for SSIM/PSNR)
    const cam = new Camera(
      {serial: 'SN0000006501', name: 'doorbell_color', mode: 'backfill', preserve_aspect: true},
      {frame: null, lastSeen: ''}
    );
    const prodEncArgs = [...buildEncoderArgs(cam, '')];
    const vCodecIdx = prodEncArgs.indexOf('-c:v');
    const colorTrIdx = prodEncArgs.lastIndexOf('-color_trc');
    const codecSlice = prodEncArgs.slice(vCodecIdx, colorTrIdx + 2);

    const encRes = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'rawvideo',
        '-framerate',
        '15',
        '-pix_fmt',
        'yuv420p',
        '-color_range',
        'tv',
        '-colorspace',
        'bt709',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-s',
        W + 'x' + H,
        '-i',
        'pipe:0',
        ...codecSlice,
        outMp4,
      ],
      {input: decOut.stdout, maxBuffer: MAX_BUF_BYTES}
    );
    assert.equal(encRes.status, 0);

    // Measure end-to-end HD player RGB24 PSNR and SSIM on the active 960x720 4:3 region
    const cmpRes = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-i',
        outMp4,
        '-i',
        srcMp4,
        '-lavfi',
        '[0:v]crop=960:720:160:0,scale=960:720:in_color_matrix=bt709:in_range=tv,format=rgb24,split[d1][d2];' +
          '[1:v]scale=960:720:flags=lanczos:in_color_matrix=bt709:in_range=pc,format=rgb24,split[r1][r2];' +
          '[d1][r1]ssim;[d2][r2]psnr',
        '-f',
        'null',
        '-',
      ],
      {encoding: 'utf8'}
    );
    const psnrMatch = /PSNR .*?average:([0-9.]+)/.exec(cmpRes.stderr);
    const ssimMatch = /SSIM .*?G:([0-9.]+)/.exec(cmpRes.stderr);
    assert.ok(psnrMatch, 'Expected PSNR summary line in ffmpeg stderr: ' + cmpRes.stderr);
    assert.ok(ssimMatch, 'Expected SSIM summary line in ffmpeg stderr: ' + cmpRes.stderr);
    const avgPsnr = Number(psnrMatch[1]);
    const greenSsim = Number(ssimMatch[1]);
    assert.equal(
      avgPsnr >= 30.0,
      true,
      'BT.709 tv normalization must keep 2K->720p RGB PSNR >= 30 dB (unfixed ~24.4 dB), got ' + avgPsnr
    );
    assert.equal(greenSsim >= 0.985, true, 'Expected green-channel SSIM >= 0.985, got ' + greenSsim);

    // Verify 1x..5x JPEG snapshot save -> load round-trips preserve BT.709 tv luma and U/V chroma without drift
    const frame0 = Buffer.from(decOut.stdout.subarray(0, FRAME));
    const yLen = W * H;
    const uLen = (W >> 1) * (H >> 1);
    const baseSnapNow = Date.now();
    let roundTripFrame = Buffer.from(frame0);
    let savedSnapPath = '';
    const refSnapRgb = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'yuv420p',
        '-color_range',
        'tv',
        '-colorspace',
        'bt709',
        '-s',
        W + 'x' + H,
        '-i',
        'pipe:0',
        '-vf',
        'scale=flags=lanczos+accurate_rnd+full_chroma_int',
        '-pix_fmt',
        'rgb24',
        '-f',
        'rawvideo',
        'pipe:1',
      ],
      {input: frame0, maxBuffer: MAX_BUF_BYTES}
    ).stdout;
    try {
      for (let cycle = 1; cycle <= 5; cycle++) {
        cam.recordDecodedFrame(roundTripFrame, roundTripFrame, {now: baseSnapNow + cycle * 1000, lastSeenHm: '12:00'});
        await saveCachedFrame(cam);
        const loaded = await loadCachedFrame(cam);
        assert.ok(loaded.frame);
        savedSnapPath = loaded.filePath;
        roundTripFrame = Buffer.from(loaded.frame);

        if (cycle === 1) {
          const verboseProbeJpg = path.join(workDir, 'verbose_probe.jpg');
          const verboseEncArgs = [...buildEncodeJpegArgs(verboseProbeJpg)];
          verboseEncArgs[verboseEncArgs.indexOf('-loglevel') + 1] = 'verbose';
          const verboseEncRes = spawnSync('ffmpeg', verboseEncArgs, {input: frame0, maxBuffer: MAX_BUF_BYTES});
          assert.equal(verboseEncRes.status, 0);
          assert.equal(
            verboseEncRes.stderr.toString('utf8').includes('YUV color matrix differs for YUV->YUV'),
            false,
            'Snapshot JPEG encode must convert BT.709->BT.601 in planar YUV without swscale intermediate-RGB drift'
          );
          const verboseDecArgs = [...buildDecodeJpegArgs(loaded.filePath)];
          verboseDecArgs[verboseDecArgs.indexOf('-loglevel') + 1] = 'verbose';
          const verboseDecRes = spawnSync('ffmpeg', verboseDecArgs, {maxBuffer: MAX_BUF_BYTES});
          assert.equal(verboseDecRes.status, 0);
          assert.equal(
            verboseDecRes.stderr.toString('utf8').includes('YUV color matrix differs for YUV->YUV'),
            false,
            'Snapshot JPEG decode must convert BT.601->BT.709 in planar YUV without swscale intermediate-RGB drift'
          );

          const diskRgb = spawnSync(
            'ffmpeg',
            [
              '-hide_banner',
              '-loglevel',
              'error',
              '-i',
              loaded.filePath,
              '-vf',
              'scale=flags=lanczos+accurate_rnd+full_chroma_int',
              '-pix_fmt',
              'rgb24',
              '-f',
              'rawvideo',
              'pipe:1',
            ],
            {maxBuffer: MAX_BUF_BYTES}
          ).stdout;
          let sumSq = 0;
          for (let i = 0; i < refSnapRgb.length; i++) {
            const diff = diskRgb[i] - refSnapRgb[i];
            sumSq += diff * diff;
          }
          const diskPsnr = 10 * Math.log10((255 * 255) / (sumSq / refSnapRgb.length));
          assert.equal(
            diskPsnr >= 40,
            true,
            'On-disk JFIF snapshot must preserve standard BT.601 pc RGB PSNR >= 40 dB, got ' + diskPsnr.toFixed(2)
          );
        }

        let loadedMaxY = 0;
        for (let i = 0; i < yLen; i++) {
          if (roundTripFrame[i] > loadedMaxY) loadedMaxY = roundTripFrame[i];
        }
        let absSumU = 0;
        let absSumV = 0;
        let signedSumU = 0;
        let signedSumV = 0;
        for (let i = 0; i < uLen; i++) {
          const du = roundTripFrame[yLen + i] - frame0[yLen + i];
          const dv = roundTripFrame[yLen + uLen + i] - frame0[yLen + uLen + i];
          absSumU += Math.abs(du);
          absSumV += Math.abs(dv);
          signedSumU += du;
          signedSumV += dv;
        }
        assert.equal(
          loadedMaxY <= 240,
          true,
          'Reloaded JPEG snapshot at cycle ' + cycle + ' must stay normalized to tv luma <= 240, got ' + loadedMaxY
        );
        assert.equal(
          absSumU / uLen <= 0.8 && absSumV / uLen <= 0.8,
          true,
          'Reloaded JPEG snapshot at cycle ' +
            cycle +
            ' must preserve BT.709 U/V chroma (meanAbs <= 0.8), got meanAbsU=' +
            (absSumU / uLen).toFixed(2) +
            ' meanAbsV=' +
            (absSumV / uLen).toFixed(2)
        );
        assert.equal(
          Math.abs(signedSumU / uLen) <= 0.25 && Math.abs(signedSumV / uLen) <= 0.25,
          true,
          'Reloaded JPEG snapshot at cycle ' +
            cycle +
            ' must not accumulate signed chroma drift, got signedU=' +
            (signedSumU / uLen).toFixed(3) +
            ' signedV=' +
            (signedSumV / uLen).toFixed(3)
        );
      }
    } finally {
      if (savedSnapPath) {
        fs.rmSync(savedSnapPath, {force: true});
      }
    }

    // Verify all 7 StatusCard/hud COLOR_* swatches decode within +-3 RGB channels through real FFmpeg BT.709 H.264
    const swatches = /** @type {const} */ ([
      ['COLOR_WHITE', COLOR_WHITE],
      ['COLOR_RED', COLOR_RED],
      ['COLOR_GREY', COLOR_GREY],
      ['COLOR_GREEN', COLOR_GREEN],
      ['COLOR_BLUE', COLOR_BLUE],
      ['COLOR_YELLOW', COLOR_YELLOW],
      ['COLOR_PURPLE', COLOR_PURPLE],
    ]);
    const swatchCanvas = Buffer.alloc(FRAME, 0x10);
    swatchCanvas.fill(0x80, W * H);
    const swatchSize = 64;
    const swatchTop = 64;
    const swatchStepX = 128;
    for (let idx = 0; idx < swatches.length; idx++) {
      const [, rgb] = swatches[idx];
      const sx = 64 + idx * swatchStepX;
      fillYuvRect(swatchCanvas, sx, swatchTop, swatchSize, swatchSize, rgb[0], rgb[1], rgb[2], 1);
      blendYuvPixel(swatchCanvas, sx + 2, swatchTop + 2, rgb[0], rgb[1], rgb[2], 1);
    }
    const swatchH264 = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'yuv420p',
        '-color_range',
        'tv',
        '-colorspace',
        'bt709',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-s',
        W + 'x' + H,
        '-i',
        'pipe:0',
        ...buildVideoCodecArgs('', '15'),
        '-frames:v',
        '1',
        '-f',
        'h264',
        'pipe:1',
      ],
      {input: swatchCanvas, maxBuffer: MAX_BUF_BYTES}
    );
    assert.equal(swatchH264.status, 0);
    const swatchRgb = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'h264',
        '-i',
        'pipe:0',
        '-vf',
        'scale=flags=lanczos+accurate_rnd+full_chroma_int:in_color_matrix=bt709:in_range=tv,format=rgb24',
        '-frames:v',
        '1',
        '-f',
        'rawvideo',
        'pipe:1',
      ],
      {input: swatchH264.stdout, maxBuffer: MAX_BUF_BYTES}
    );
    assert.equal(swatchRgb.status, 0);
    for (let idx = 0; idx < swatches.length; idx++) {
      const [name, expectedRgb] = swatches[idx];
      const cx = 64 + idx * swatchStepX + (swatchSize >> 1);
      const cy = swatchTop + (swatchSize >> 1);
      const off = (cy * W + cx) * 3;
      const actualRgb = [swatchRgb.stdout[off], swatchRgb.stdout[off + 1], swatchRgb.stdout[off + 2]];
      for (let ch = 0; ch < 3; ch++) {
        assert.equal(
          Math.abs(actualRgb[ch] - expectedRgb[ch]) <= 3,
          true,
          name +
            ' channel ' +
            ch +
            ' shifted under BT.709 decode: expected [' +
            expectedRgb.join(',') +
            '], got [' +
            actualRgb.join(',') +
            ']'
        );
      }
    }

    // Verify untagged (AVCOL_SPC_UNSPECIFIED) >= 720p H.264/HEVC streams do not trigger erroneous bt601->bt709
    // intermediate-RGB conversion in swscale, while explicit smpte170m/bt470bg SD inputs convert cleanly to bt709 tv.
    const redLavfi = (/** @type {string} */ size) => 'color=c=#ef4444:size=' + size + ':rate=1:duration=1,format=rgb24';
    const refRedYuv = execFileSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        redLavfi(W + 'x' + H),
        '-vf',
        'scale=' + W + ':' + H + ':out_color_matrix=bt709:out_range=tv',
        '-frames:v',
        '1',
        '-pix_fmt',
        'yuv420p',
        '-f',
        'rawvideo',
        'pipe:1',
      ],
      {maxBuffer: MAX_BUF_BYTES}
    );
    const expRedY = refRedYuv[0];
    const expRedU = refRedYuv[yLen];
    const expRedV = refRedYuv[yLen + uLen];

    const untaggedHdH264 = execFileSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        redLavfi('1280x720') + ',scale=out_color_matrix=bt709:out_range=tv,format=yuv420p',
        '-x264-params',
        'colormatrix=undef:colorprim=undef:transfer=undef',
        '-f',
        'h264',
        'pipe:1',
      ],
      {maxBuffer: MAX_BUF_BYTES}
    );
    const taggedHdHevcPc = execFileSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        redLavfi('1920x1080') + ',scale=out_color_matrix=bt709:out_range=pc,format=yuvj420p',
        '-c:v',
        'libx265',
        '-preset',
        'ultrafast',
        '-x265-params',
        'range=full:colormatrix=bt709:colorprim=bt709:transfer=bt709:log-level=error',
        '-f',
        'hevc',
        'pipe:1',
      ],
      {maxBuffer: MAX_BUF_BYTES}
    );
    const untaggedEufyBt601HevcPc = execFileSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        redLavfi('1920x1080') +
          ',scale=out_color_matrix=bt601:out_range=pc,format=yuvj420p,' +
          'setparams=colorspace=unknown:color_primaries=unknown:color_trc=unknown',
        '-c:v',
        'libx265',
        '-preset',
        'ultrafast',
        '-x265-params',
        'range=full:log-level=error',
        '-f',
        'hevc',
        'pipe:1',
      ],
      {maxBuffer: MAX_BUF_BYTES}
    );
    const sdSmpte170m = execFileSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        redLavfi('640x480') + ',scale=out_color_matrix=smpte170m:out_range=tv,format=yuv420p',
        '-colorspace',
        'smpte170m',
        '-color_primaries',
        'smpte170m',
        '-color_trc',
        'smpte170m',
        '-color_range',
        'tv',
        '-f',
        'h264',
        'pipe:1',
      ],
      {maxBuffer: MAX_BUF_BYTES}
    );
    const hdBt601Explicit = execFileSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        redLavfi('1280x720') + ',scale=out_color_matrix=bt601:out_range=tv,format=yuv420p',
        '-colorspace',
        'bt470bg',
        '-color_primaries',
        'bt470bg',
        '-color_trc',
        'gamma28',
        '-color_range',
        'tv',
        '-f',
        'h264',
        'pipe:1',
      ],
      {maxBuffer: MAX_BUF_BYTES}
    );

    const fillFilter = buildScaleFilter(false);
    for (const [label, vfmt, payload] of /** @type {const} */ ([
      ['untagged 720p H.264', 'h264', untaggedHdH264],
      ['tagged BT.709 1080p HEVC pc', 'hevc', taggedHdHevcPc],
    ])) {
      const verboseArgs = [...buildP2pDecoderArgs(vfmt, fillFilter)];
      verboseArgs[verboseArgs.indexOf('-loglevel') + 1] = 'verbose';
      const hdRes = spawnSync('ffmpeg', verboseArgs, {input: payload, maxBuffer: MAX_BUF_BYTES});
      assert.equal(hdRes.status, 0);
      assert.equal(
        hdRes.stderr.toString('utf8').includes('YUV color matrix differs for YUV->YUV, using intermediate RGB'),
        false,
        label + ' must not trigger erroneous bt601->bt709 intermediate-RGB conversion in swscale'
      );
      assert.equal(Math.abs(hdRes.stdout[0] - expRedY) <= 2, true, label + ' Y mismatch: ' + hdRes.stdout[0]);
      assert.equal(Math.abs(hdRes.stdout[yLen] - expRedU) <= 2, true, label + ' U mismatch: ' + hdRes.stdout[yLen]);
      assert.equal(
        Math.abs(hdRes.stdout[yLen + uLen] - expRedV) <= 2,
        true,
        label + ' V mismatch: ' + hdRes.stdout[yLen + uLen]
      );
    }

    for (const [label, vfmt, payload] of /** @type {const} */ ([
      ['SD smpte170m', 'h264', sdSmpte170m],
      ['HD 720p explicit bt470bg', 'h264', hdBt601Explicit],
      ['untagged Eufy BT.601 1080p HEVC pc', 'hevc', untaggedEufyBt601HevcPc],
    ])) {
      const bt601VerboseArgs = [...buildP2pDecoderArgs(vfmt, fillFilter)];
      bt601VerboseArgs[bt601VerboseArgs.indexOf('-loglevel') + 1] = 'verbose';
      const bt601Res = spawnSync('ffmpeg', bt601VerboseArgs, {input: payload, maxBuffer: MAX_BUF_BYTES});
      assert.equal(bt601Res.status, 0);
      assert.equal(
        bt601Res.stderr.toString('utf8').includes('YUV color matrix differs for YUV->YUV, using intermediate RGB'),
        true,
        label + ' must convert BT.601 input to BT.709 instead of being masked by iall=bt709'
      );
      assert.equal(Math.abs(bt601Res.stdout[0] - expRedY) <= 3, true, label + ' Y mismatch: ' + bt601Res.stdout[0]);
      assert.equal(
        Math.abs(bt601Res.stdout[yLen] - expRedU) <= 3,
        true,
        label + ' U mismatch: ' + bt601Res.stdout[yLen]
      );
      assert.equal(
        Math.abs(bt601Res.stdout[yLen + uLen] - expRedV) <= 3,
        true,
        label + ' V mismatch: ' + bt601Res.stdout[yLen + uLen]
      );
    }
  });

  it(
    'RT-65: streams HomeBase backfill clips over RTSP without 128ms AAC mux clumping, slow-motion drift, ' +
      'or 10/20 fps audio desync',
    async () => {
      // Regression RT-65 (Parts B & C): (1) -max_interleave_delta 0 meant unlimited mux hold in libavformat/mux.c,
      // clumping 2 video frames at 0ms every 128ms while unanchored 62ms/67ms timers + 55ms stdin drains dropped ticks
      // and stretched 15 fps clips into ~13.8 fps; (2) ignoring metadata.videoFPS played 20 fps clips in 0.75x slow
      // motion and 10 fps IR night-vision clips in 1.5x fast-forward.
      const hevc15 = execFileSync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=1280x720:rate=15:duration=3',
          '-pix_fmt',
          'yuv420p',
          '-c:v',
          'libx265',
          '-preset',
          'ultrafast',
          '-x265-params',
          'keyint=15:min-keyint=15:scenecut=0:bframes=0:log-level=error',
          '-f',
          'hevc',
          'pipe:1',
        ],
        {maxBuffer: MAX_BUF_BYTES}
      );
      const aac3s = execFileSync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=440:sample_rate=16000:duration=3',
          '-c:a',
          'aac',
          '-b:a',
          '16k',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-f',
          'adts',
          'pipe:1',
        ],
        {maxBuffer: MAX_BUF_BYTES}
      );
      const aus15 = splitHevcAccessUnits(hevc15);
      const adts3s = splitAdtsFrames(aac3s);
      assert.equal(aus15.length, 45);

      /** @type {Array<{ wallMs: number, rtpTs: number }>} */
      const receivedVideo = [];
      /** @type {Array<{ rtpTs: number, auHdrBits: number }>} */
      const receivedAudio = [];
      /** @type {Buffer[]} */
      const receivedVideoNals = [];
      let announceSdp = '';
      /** @type {Set<import('node:net').Socket>} */
      const sockets = new Set();
      let recordReady = false;
      let videoChannel = 0;
      let audioChannel = 2;

      const sink = net.createServer((sock) => {
        sockets.add(sock);
        sock.on('error', () => {});
        let buf = Buffer.alloc(0);
        sock.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          while (buf.length > 0) {
            if (buf[0] === RTP_MAGIC) {
              if (buf.length < INTERLEAVED_HDR_BYTES) break;
              const ch = buf[1];
              const len = buf.readUInt16BE(2);
              if (buf.length < INTERLEAVED_HDR_BYTES + len) break;
              const rtp = buf.subarray(INTERLEAVED_HDR_BYTES, INTERLEAVED_HDR_BYTES + len);
              buf = buf.subarray(INTERLEAVED_HDR_BYTES + len);
              if (ch === videoChannel && rtp.length >= RTP_HDR_BYTES) {
                if (rtp.length > RTP_HDR_BYTES && receivedVideoNals.length < 4) {
                  const nalType = rtp[RTP_HDR_BYTES] & 0x1f;
                  if (nalType >= 1 && nalType <= 23) {
                    receivedVideoNals.push(Buffer.from(rtp.subarray(RTP_HDR_BYTES)));
                  }
                }
                if ((rtp[1] & RTP_MARKER) !== 0) {
                  receivedVideo.push({wallMs: performance.now(), rtpTs: rtp.readUInt32BE(4)});
                }
              } else if (ch === audioChannel && rtp.length >= RTP_HDR_BYTES + 4) {
                receivedAudio.push({
                  rtpTs: rtp.readUInt32BE(4),
                  auHdrBits: rtp.readUInt16BE(RTP_HDR_BYTES),
                });
              }
            } else {
              const idx = buf.indexOf('\r\n\r\n');
              if (idx < 0) break;
              const hdr = buf.subarray(0, idx).toString('utf8');
              const lines = hdr.split('\r\n');
              const [method, uri] = (lines[0] || '').split(' ');
              const cseq = ((lines.find((l) => /^cseq:/i.test(l)) || 'CSeq: 1').split(':')[1] || '1').trim();
              const cl = lines.find((l) => /^content-length:/i.test(l));
              const contentLen = cl ? Number((cl.split(':')[1] || '0').trim()) : 0;
              if (buf.length < idx + INTERLEAVED_HDR_BYTES + contentLen) break;
              const body = buf.subarray(idx + INTERLEAVED_HDR_BYTES, idx + INTERLEAVED_HDR_BYTES + contentLen);
              buf = buf.subarray(idx + INTERLEAVED_HDR_BYTES + contentLen);
              if (method === 'ANNOUNCE') {
                announceSdp = body.toString('utf8');
              }
              if (method === 'OPTIONS') {
                sock.write(
                  'RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nPublic: OPTIONS, ANNOUNCE, SETUP, RECORD, TEARDOWN\r\n\r\n'
                );
              } else if (method === 'SETUP') {
                const tr = lines.find((l) => /^transport:/i.test(l)) || '';
                const m = tr.match(/interleaved=(\d+-\d+)/i);
                const inter = m ? m[1] : '0-1';
                if ((uri || '').includes('streamid=0')) videoChannel = Number(inter.split('-')[0]);
                if ((uri || '').includes('streamid=1')) audioChannel = Number(inter.split('-')[0]);
                sock.write(
                  'RTSP/1.0 200 OK\r\nCSeq: ' +
                    cseq +
                    '\r\nSession: 1\r\nTransport: RTP/AVP/TCP;unicast;mode=record;interleaved=' +
                    inter +
                    '\r\n\r\n'
                );
              } else {
                sock.write('RTSP/1.0 200 OK\r\nCSeq: ' + cseq + '\r\nSession: 1\r\n\r\n');
                if (method === 'RECORD') recordReady = true;
              }
            }
          }
        });
      });

      const sinkPort = await listenEphemeral(sink);
      let encStderr = '';
      configureEncoderHooks({
        spawn: /** @type {typeof spawn} */ (
          /** @type {unknown} */ (
            /**
             * @param {string} cmd
             * @param {readonly string[]} args
             * @param {import('node:child_process').SpawnOptions} opts
             */
            (cmd, args, opts) => {
              const patched = [...args];
              patched[patched.length - 1] = 'rtsp://' + LOOPBACK_HOST + ':' + sinkPort + '/doorbell';
              const proc = spawn(cmd, patched, opts);
              if (proc.stderr) {
                proc.stderr.on('data', (d) => {
                  encStderr += String(d);
                });
              }
              return proc;
            }
          )
        ),
      });

      const cam = new Camera(
        {
          serial: 'SN0000006502',
          name: 'doorbell_smooth',
          mode: 'backfill',
          station_serial: 'SN0000000801',
          card_show_on_live: false,
        },
        {frame: Buffer.alloc(FRAME, 0x20), lastSeen: '12:00'},
        renderCameraCards
      );

      try {
        startEncoder(cam);
        startMediaTickers([cam]);
        const recordDeadline = Date.now() + 3000;
        while (!recordReady && Date.now() < recordDeadline) {
          await delay(20);
        }
        assert.equal(recordReady, true);
        await delay(500);

        const videoBefore = receivedVideo.length;
        cam.beginBackfillDownload(
          {
            storagePath: '/zx/rt65_15fps.zxvideo',
            cipherId: 1,
            clipMs: Date.now() - 10_000,
            event: 'person detected',
            personName: '',
            reason: 'person detected',
          },
          Date.now()
        );
        cam.getSession().markP2pStreamReady(Date.now(), false);

        // Feed 3s clip at 6x HomeBase 3 burst speed (~500ms transfer)
        let vIdx = 0;
        let aIdx = 0;
        const feedStart = performance.now();
        while (vIdx < aus15.length || aIdx < adts3s.length) {
          const mediaSec = ((performance.now() - feedStart) * 6) / 1000;
          while (vIdx < aus15.length && vIdx / 15 <= mediaSec) {
            onVideo(cam, {
              buffer: aus15[vIdx++],
              metadata: {videoCodec: 'H265', videoWidth: 1280, videoHeight: 720, videoFPS: 15},
            });
          }
          while (aIdx < adts3s.length && (aIdx * 1024) / 16000 <= mediaSec) {
            onAudio(cam, {buffer: adts3s[aIdx++]});
          }
          if (vIdx >= aus15.length && aIdx >= adts3s.length) break;
          await delay(30);
        }
        flushDecoderInput(cam);
        cam.markDownloadFinished(Date.now());

        const completeDeadline = Date.now() + 8000;
        while (
          !cam.isDownloadComplete(Date.now(), {postPlaybackHoldMs: 50, minPlaybackMs: 0}) &&
          Date.now() < completeDeadline
        ) {
          await delay(25);
        }
        assert.equal(cam.getBackfill().toStatusSummary(true, 'idle').played_frames, 45);
        await delay(60);

        // Inspect steady backfill RTP frames (skip pre-decode idle cards and transition frames 0..1)
        const steadyStart = Math.max(videoBefore + 2, receivedVideo.length - 43);
        const bfSlice = receivedVideo.slice(steadyStart, receivedVideo.length - 1);
        assert.equal(bfSlice.length >= 40, true);
        /** @type {number[]} */
        const wallGaps = [];
        /** @type {number[]} */
        const rtpStepsMs = [];
        for (let i = 1; i < bfSlice.length; i++) {
          wallGaps.push(bfSlice[i].wallMs - bfSlice[i - 1].wallMs);
          rtpStepsMs.push(((bfSlice[i].rtpTs - bfSlice[i - 1].rtpTs) >>> 0) / 90);
        }
        const clumped = wallGaps.filter((g) => g <= 5).length;
        const sortedRtp = [...rtpStepsMs].sort((a, b) => a - b);
        const medianRtpMs = sortedRtp[Math.floor(sortedRtp.length / 2)] || 0;
        const p95RtpMs = sortedRtp[Math.floor(sortedRtp.length * 0.95)] || 0;
        const activeSpanSec = (bfSlice[bfSlice.length - 1].wallMs - bfSlice[0].wallMs) / 1000;
        const expectedSpanSec = (bfSlice.length - 1) / 15;

        assert.equal(clumped, 0, 'Expected 0 mux-clumped frames (<=5ms gap), got ' + clumped);
        assert.equal(
          Math.abs(medianRtpMs - 66.7) <= 6,
          true,
          'Expected median RTP step ~66.7ms, got ' + medianRtpMs.toFixed(1)
        );
        assert.equal(p95RtpMs <= 80, true, 'Expected p95 RTP step <= 80ms (unfixed >=89-144ms), got ' + p95RtpMs);
        assert.equal(
          Math.abs(activeSpanSec - expectedSpanSec) <= 0.14,
          true,
          'Expected active 15.00 fps span within 0.14s of ' +
            expectedSpanSec.toFixed(2) +
            's, got ' +
            activeSpanSec.toFixed(2)
        );
        assert.equal((encStderr.match(/Non-monotonic DTS/gi) || []).length, 0, 'Expected 0 Non-monotonic DTS');
        assert.equal(receivedAudio.length >= 40, true, 'Expected >=40 unbatched AAC RTP packets');
        assert.equal(
          receivedAudio.every((pkt) => pkt.auHdrBits === 16),
          true,
          'Expected unbatched 1-frame RFC 3640 AAC RTP packets (auHdrBits === 16)'
        );
        const sprop = /sprop-parameter-sets=([A-Za-z0-9+/=]+),([A-Za-z0-9+/=]+)/.exec(announceSdp);
        assert.ok(sprop, 'Expected sprop-parameter-sets in RTSP ANNOUNCE SDP');
        const sc = Buffer.from([0, 0, 0, 1]);
        const traceOut = spawnSync(
          'ffmpeg',
          ['-hide_banner', '-f', 'h264', '-i', 'pipe:0', '-c:v', 'copy', '-bsf:v', 'trace_headers', '-f', 'null', '-'],
          {
            input: Buffer.concat([
              sc,
              Buffer.from(sprop[1], 'base64'),
              sc,
              Buffer.from(sprop[2], 'base64'),
              ...receivedVideoNals.flatMap((n) => [sc, n]),
            ]),
            encoding: 'utf8',
          }
        );
        assert.match(traceOut.stderr, /num_units_in_tick\s+[01]+\s*=\s*1\b/);
        assert.match(traceOut.stderr, /time_scale\s+[01]+\s*=\s*30\b/);
        assert.match(traceOut.stderr, /fixed_frame_rate_flag\s+1\s*=\s*1\b/);
      } finally {
        stopDecoder(cam);
        stopMediaTickers();
        stopEncoder(cam);
        cam.stopEncoderProcess();
        for (const s of sockets) s.destroy();
        sink.close();
      }

      // Part C: Verify 20 fps clips decimate to 15 fps (30 of 40 frames) and 10 fps night-vision clips pace at 100ms
      const fps20Cam = new Camera(
        {serial: 'SN0000006503', name: 'doorbell_20fps', mode: 'backfill', card_show_on_live: false},
        {frame: null, lastSeen: ''},
        renderCameraCards
      );
      fps20Cam.attachEncoder({stdin: {writable: true, writableNeedDrain: false, write: () => true}}, 50_000);
      fps20Cam.beginBackfillDownload(
        {
          storagePath: '/zx/rt65_20fps.zxvideo',
          cipherId: 2,
          clipMs: 40_000,
          event: 'person',
          personName: '',
          reason: 'person',
        },
        50_000
      );
      fps20Cam
        .getSession()
        .getDecoder()
        .attach({stdin: {writable: true, write: () => true, end() {}}});
      onVideo(fps20Cam, {
        buffer: aus15[0],
        metadata: {videoCodec: 'H265', videoWidth: 1280, videoHeight: 720, videoFPS: 20},
      });
      const rawBuf = Buffer.alloc(FRAME, 0x42);
      for (let i = 0; i < 40; i++) {
        handleDecodedP2pFrame(fps20Cam, rawBuf, 50_100 + i);
      }
      // 40 frames at 20 fps (2.0s) -> 1 committed Frame 0 + 29 buffered = 30 frames at 15 fps (2.0s)
      assert.equal(fps20Cam.getBackfill().getPlayback().getBufferedFrames().length, 29);

      const fps10Cam = new Camera(
        {serial: 'SN0000006504', name: 'doorbell_10fps', mode: 'backfill', card_show_on_live: false},
        {frame: null, lastSeen: ''},
        renderCameraCards
      );
      let fps10Writes = 0;
      fps10Cam.attachEncoder(
        {
          stdin: {
            writable: true,
            writableNeedDrain: false,
            write() {
              fps10Writes++;
              return true;
            },
          },
        },
        60_000
      );
      fps10Cam.beginBackfillDownload(
        {
          storagePath: '/zx/rt65_10fps.zxvideo',
          cipherId: 3,
          clipMs: 50_000,
          event: 'motion',
          personName: '',
          reason: 'motion',
        },
        60_000
      );
      fps10Cam
        .getSession()
        .getDecoder()
        .attach({stdin: {writable: true, write: () => true, end() {}}});
      onVideo(fps10Cam, {
        buffer: aus15[0],
        metadata: {videoCodec: 'H265', videoWidth: 1280, videoHeight: 720, videoFPS: 10},
      });
      for (let i = 0; i < 4; i++) {
        rawBuf[0] = 0x20 + i;
        handleDecodedP2pFrame(fps10Cam, rawBuf, 60_100 + i);
      }
      assert.equal(fps10Writes, 1);
      pushFrameToEncoder(fps10Cam, 60_167);
      assert.equal(fps10Writes, 1, '10 fps night-vision clip must not fast-forward on +67ms tick');
      pushFrameToEncoder(fps10Cam, 60_200);
      assert.equal(fps10Writes, 2, '10 fps night-vision clip advances at +100ms');
    }
  );
});
