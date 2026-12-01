// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Deterministic lavfi HEVC/H.264 + AAC ADTS clip generators and bitstream frame splitters:
 *   - Generates a 1920x1080 15 fps libx265 (keyint=30, 12s) video clip, a 1280x720 15 fps single-slice libx264
 *     (keyint=15, 5s) RTSP source clip, and 16 kHz mono 16k AAC ADTS clips cached under .tmp/perf/media by SHA-256
 *     args hash.
 *   - Splits Annex-B HEVC/H.264 bitstreams into discrete access units and ADTS streams into individual AAC frames.
 */
'use strict';

const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const DEFAULT_MEDIA_CACHE_DIR = path.join(ROOT, '.tmp', 'perf', 'media');

const DEFAULT_CLIP_DURATION_SEC = 12;
const DEFAULT_RTSP_CLIP_DURATION_SEC = 5;
const CLIP_WIDTH = 1920;
const CLIP_HEIGHT = 1080;
const RTSP_CLIP_WIDTH = 1280;
const RTSP_CLIP_HEIGHT = 720;
const CLIP_FPS = 15;
const CLIP_KEYINT = 30;
const RTSP_CLIP_KEYINT = 15;
const CLIP_SAMPLE_RATE = 16_000;
const AAC_SAMPLES_PER_FRAME = 1_024;
const SINE_FREQ_HZ = 440;
const HASH_PREFIX_LEN = 12;

const ANNEXB_SHORT_LEN = 3;
const ANNEXB_LONG_LEN = 4;
const HEVC_NAL_TYPE_MASK = 0x3f;
const HEVC_VCL_MAX_EXCL = 32;
const HEVC_FIRST_SLICE_MASK = 0x80;
const HEVC_NAL_VPS = 32;
const HEVC_NAL_SPS = 33;
const HEVC_NAL_PPS = 34;
const HEVC_NAL_AUD = 35;
const HEVC_NAL_PREFIX_SEI = 39;

const H264_NAL_TYPE_MASK = 0x1f;
const H264_NAL_SLICE = 1;
const H264_NAL_IDR = 5;
const H264_NAL_SEI = 6;
const H264_NAL_SPS = 7;
const H264_NAL_PPS = 8;
const H264_NAL_AUD = 9;
const H264_FIRST_MB_ZERO_MASK = 0x80;

const ADTS_MIN_HEADER_BYTES = 7;
const ADTS_CRC_HEADER_BYTES = 9;
const ADTS_NO_CRC_MASK = 0x01;
const ADTS_LEN_HIGH_MASK = 0x03;
const ADTS_LEN_HIGH_SHIFT = 11;
const ADTS_LEN_MID_SHIFT = 3;
const ADTS_LEN_LOW_SHIFT = 5;

/**
 * Resolves the configured ffmpeg executable name or path (honouring PERF_FFMPEG_BIN for tests).
 *
 * @param {string} [overrideBin] - Explicit binary override.
 * @returns {string}
 */
function resolveFfmpegBin(overrideBin) {
  return overrideBin || process.env.PERF_FFMPEG_BIN || 'ffmpeg';
}

/**
 * Returns true when the configured ffmpeg binary is installed and runnable.
 *
 * @param {string} [overrideBin] - Optional binary override.
 * @returns {boolean}
 */
function hasFfmpegAvailable(overrideBin) {
  const bin = resolveFfmpegBin(overrideBin);
  try {
    execFileSync(bin, ['-version'], {stdio: 'ignore'});
    return true;
  } catch (err) {
    // Graceful skip path when ffmpeg is absent.
    return false;
  }
}

/**
 * Splits an Annex-B HEVC byte stream into per-frame access units (keeping VPS/SPS/PPS/SEI prefixes
 * attached to the VCL frame that follows them).
 *
 * @param {Buffer} buf - Raw Annex-B HEVC stream buffer.
 * @returns {Buffer[]}
 */
function splitHevcAccessUnits(buf) {
  if (buf.length === 0) {
    return [];
  }
  /** @type {number[]} */
  const starts = [];
  for (let i = 0; i + ANNEXB_SHORT_LEN < buf.length; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0 && (buf[i + 2] === 1 || (buf[i + 2] === 0 && buf[i + 3] === 1))) {
      starts.push(i);
      i += 2;
    }
  }
  if (starts.length === 0) {
    return [buf];
  }
  starts.push(buf.length);

  /** @type {Buffer[]} */
  const aus = [];
  let auStart = starts[0];
  let hasVcl = false;

  for (let k = 0; k < starts.length - 1; k++) {
    const startOffset = starts[k];
    const hdrOffset = buf[startOffset + 2] === 1 ? startOffset + ANNEXB_SHORT_LEN : startOffset + ANNEXB_LONG_LEN;
    if (hdrOffset + 2 >= buf.length) {
      break;
    }
    const nalType = (buf[hdrOffset] >> 1) & HEVC_NAL_TYPE_MASK;
    const isVcl = nalType < HEVC_VCL_MAX_EXCL;
    const isFirstSlice = isVcl && (buf[hdrOffset + 2] & HEVC_FIRST_SLICE_MASK) !== 0;
    const isLeadingNonVcl =
      nalType === HEVC_NAL_VPS ||
      nalType === HEVC_NAL_SPS ||
      nalType === HEVC_NAL_PPS ||
      nalType === HEVC_NAL_AUD ||
      nalType === HEVC_NAL_PREFIX_SEI;

    if (hasVcl && (isLeadingNonVcl || isFirstSlice)) {
      aus.push(buf.subarray(auStart, startOffset));
      auStart = startOffset;
      hasVcl = false;
    }
    if (isVcl) {
      hasVcl = true;
    }
  }
  aus.push(buf.subarray(auStart));
  return aus;
}

/**
 * Splits a raw ADTS AAC byte stream into individual ADTS frames using the 13-bit aac_frame_length field.
 *
 * @param {Buffer} buf - Raw ADTS stream buffer.
 * @returns {Buffer[]}
 */
function splitAdtsFrames(buf) {
  /** @type {Buffer[]} */
  const frames = [];
  let offset = 0;
  while (offset + ADTS_MIN_HEADER_BYTES <= buf.length) {
    const frameLen =
      ((buf[offset + 3] & ADTS_LEN_HIGH_MASK) << ADTS_LEN_HIGH_SHIFT) |
      (buf[offset + 4] << ADTS_LEN_MID_SHIFT) |
      (buf[offset + 5] >> ADTS_LEN_LOW_SHIFT);
    if (frameLen < ADTS_MIN_HEADER_BYTES || offset + frameLen > buf.length) {
      break;
    }
    frames.push(buf.subarray(offset, offset + frameLen));
    offset += frameLen;
  }
  return frames;
}

/**
 * Generates (or loads from .tmp/perf/media cache by args hash) the deterministic lavfi HEVC + AAC clip
 * and returns its split HEVC access units and ADTS frames.
 *
 * @param {{
 *   ffmpegBin?: string,
 *   cacheDir?: string,
 *   durationSec?: number,
 * }} [opts={}] - Optional binary, cache directory, and clip duration overrides.
 * @returns {Readonly<{
 *   cached: boolean,
 *   argsHash: string,
 *   hevcPath: string,
 *   aacPath: string,
 *   videoAus: readonly Buffer[],
 *   audioFrames: readonly Buffer[],
 * }>}
 */
function ensureCachedMediaClip(opts = {}) {
  const ffmpegBin = resolveFfmpegBin(opts.ffmpegBin);
  const cacheDir = opts.cacheDir || DEFAULT_MEDIA_CACHE_DIR;
  const durationSec = Math.max(1, Math.trunc(opts.durationSec ?? DEFAULT_CLIP_DURATION_SEC));

  const videoSpecArgs = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=' + CLIP_WIDTH + 'x' + CLIP_HEIGHT + ':rate=' + CLIP_FPS + ':duration=' + durationSec,
    '-pix_fmt',
    'yuv420p',
    '-c:v',
    'libx265',
    '-preset',
    'ultrafast',
    '-x265-params',
    'keyint=' + CLIP_KEYINT + ':scenecut=0:log-level=error',
    '-f',
    'hevc',
  ];
  const audioSpecArgs = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=' + SINE_FREQ_HZ + ':sample_rate=' + CLIP_SAMPLE_RATE + ':duration=' + durationSec,
    '-c:a',
    'aac',
    '-b:a',
    '16k',
    '-ac',
    '1',
    '-ar',
    String(CLIP_SAMPLE_RATE),
    '-f',
    'adts',
  ];

  const argsHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({videoSpecArgs, audioSpecArgs}))
    .digest('hex')
    .slice(0, HASH_PREFIX_LEN);

  fs.mkdirSync(cacheDir, {recursive: true});
  const hevcPath = path.join(cacheDir, argsHash + '-clip.hevc');
  const aacPath = path.join(cacheDir, argsHash + '-clip.aac');

  const hasHevc = fs.existsSync(hevcPath) && fs.statSync(hevcPath).size > 0;
  const hasAac = fs.existsSync(aacPath) && fs.statSync(aacPath).size > 0;
  const cached = hasHevc && hasAac;

  if (!cached) {
    const tmpSuffix = '.tmp-' + process.pid + '-' + Date.now();
    const tmpHevc = hevcPath + tmpSuffix;
    const tmpAac = aacPath + tmpSuffix;
    try {
      execFileSync(ffmpegBin, [...videoSpecArgs, tmpHevc], {stdio: ['ignore', 'ignore', 'pipe']});
      execFileSync(ffmpegBin, [...audioSpecArgs, tmpAac], {stdio: ['ignore', 'ignore', 'pipe']});
      fs.renameSync(tmpHevc, hevcPath);
      fs.renameSync(tmpAac, aacPath);
    } finally {
      fs.rmSync(tmpHevc, {force: true});
      fs.rmSync(tmpAac, {force: true});
    }
  }

  const videoAus = Object.freeze(splitHevcAccessUnits(fs.readFileSync(hevcPath)));
  const audioFrames = Object.freeze(splitAdtsFrames(fs.readFileSync(aacPath)));

  return Object.freeze({
    cached,
    argsHash,
    hevcPath,
    aacPath,
    videoAus,
    audioFrames,
  });
}

/**
 * Strips the 7-byte (or 9-byte CRC) ADTS header from an ADTS AAC frame for RFC 3640 RTP packetization.
 *
 * @param {Buffer} adtsFrame - Single ADTS AAC frame buffer.
 * @returns {Buffer}
 */
function stripAdtsHeader(adtsFrame) {
  const hdrBytes = (adtsFrame[1] & ADTS_NO_CRC_MASK) === 0 ? ADTS_CRC_HEADER_BYTES : ADTS_MIN_HEADER_BYTES;
  return adtsFrame.subarray(Math.min(hdrBytes, adtsFrame.length));
}

/**
 * Splits an Annex-B H.264 byte stream into per-frame NAL arrays (without start codes) and extracts SPS/PPS NALs.
 *
 * @param {Buffer} buf - Raw Annex-B H.264 stream buffer.
 * @returns {Readonly<{
 *   sps: Buffer,
 *   pps: Buffer,
 *   videoAus: ReadonlyArray<ReadonlyArray<Buffer>>,
 * }>}
 */
function splitH264AccessUnits(buf) {
  if (buf.length === 0) {
    return Object.freeze({sps: Buffer.alloc(0), pps: Buffer.alloc(0), videoAus: Object.freeze([])});
  }
  /** @type {Array<{ start: number, hdr: number }>} */
  const nals = [];
  for (let i = 0; i + ANNEXB_SHORT_LEN < buf.length; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      nals.push({start: i, hdr: i + ANNEXB_SHORT_LEN});
      i += 2;
    } else if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1) {
      nals.push({start: i, hdr: i + ANNEXB_LONG_LEN});
      i += 3;
    }
  }

  let sps = Buffer.alloc(0);
  let pps = Buffer.alloc(0);
  /** @type {Array<ReadonlyArray<Buffer>>} */
  const videoAus = [];
  /** @type {Buffer[]} */
  let currentAu = [];
  let hasVcl = false;

  for (let idx = 0; idx < nals.length; idx++) {
    const end = idx + 1 < nals.length ? nals[idx + 1].start : buf.length;
    const rawNal = buf.subarray(nals[idx].hdr, end);
    if (rawNal.length === 0) {
      continue;
    }
    const nalType = rawNal[0] & H264_NAL_TYPE_MASK;
    if (nalType === H264_NAL_SPS && sps.length === 0) {
      sps = rawNal;
    } else if (nalType === H264_NAL_PPS && pps.length === 0) {
      pps = rawNal;
    }
    const isVcl = nalType === H264_NAL_SLICE || nalType === H264_NAL_IDR;
    const isFirstSlice = isVcl && rawNal.length > 1 && (rawNal[1] & H264_FIRST_MB_ZERO_MASK) !== 0;
    const isLeadingNonVcl =
      nalType === H264_NAL_SPS || nalType === H264_NAL_PPS || nalType === H264_NAL_SEI || nalType === H264_NAL_AUD;

    if (hasVcl && (isLeadingNonVcl || isFirstSlice)) {
      videoAus.push(Object.freeze(currentAu));
      currentAu = [];
      hasVcl = false;
    }
    currentAu.push(rawNal);
    if (isVcl) {
      hasVcl = true;
    }
  }
  if (currentAu.length > 0 && hasVcl) {
    videoAus.push(Object.freeze(currentAu));
  }
  return Object.freeze({sps, pps, videoAus: Object.freeze(videoAus)});
}

/**
 * Generates (or loads from .tmp/perf/media cache by args hash) a deterministic 1280x720 15 fps single-slice
 * H.264 + 16 kHz mono AAC clip for loopback RTSP pull decoder benchmarks.
 *
 * @param {{
 *   ffmpegBin?: string,
 *   cacheDir?: string,
 *   durationSec?: number,
 * }} [opts={}] - Optional binary, cache directory, and clip duration overrides.
 * @returns {Readonly<{
 *   cached: boolean,
 *   argsHash: string,
 *   h264Path: string,
 *   aacPath: string,
 *   sps: Buffer,
 *   pps: Buffer,
 *   videoAus: ReadonlyArray<ReadonlyArray<Buffer>>,
 *   audioPayloads: readonly Buffer[],
 * }>}
 */
function ensureCachedH264RtspClip(opts = {}) {
  const ffmpegBin = resolveFfmpegBin(opts.ffmpegBin);
  const cacheDir = opts.cacheDir || DEFAULT_MEDIA_CACHE_DIR;
  const durationSec = Math.max(1, Math.trunc(opts.durationSec ?? DEFAULT_RTSP_CLIP_DURATION_SEC));

  const videoSpecArgs = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=' + RTSP_CLIP_WIDTH + 'x' + RTSP_CLIP_HEIGHT + ':rate=' + CLIP_FPS + ':duration=' + durationSec,
    '-pix_fmt',
    'yuv420p',
    '-threads',
    '1',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-tune',
    'zerolatency',
    '-bf',
    '0',
    '-x264-params',
    'keyint=' + RTSP_CLIP_KEYINT + ':min-keyint=' + RTSP_CLIP_KEYINT + ':scenecut=0:slices=1',
    '-f',
    'h264',
  ];
  const audioSpecArgs = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=' + SINE_FREQ_HZ + ':sample_rate=' + CLIP_SAMPLE_RATE + ':duration=' + durationSec,
    '-c:a',
    'aac',
    '-b:a',
    '16k',
    '-ac',
    '1',
    '-ar',
    String(CLIP_SAMPLE_RATE),
    '-f',
    'adts',
  ];

  const argsHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({videoSpecArgs, audioSpecArgs}))
    .digest('hex')
    .slice(0, HASH_PREFIX_LEN);

  fs.mkdirSync(cacheDir, {recursive: true});
  const h264Path = path.join(cacheDir, argsHash + '-rtsp.h264');
  const aacPath = path.join(cacheDir, argsHash + '-rtsp.aac');

  const hasH264 = fs.existsSync(h264Path) && fs.statSync(h264Path).size > 0;
  const hasAac = fs.existsSync(aacPath) && fs.statSync(aacPath).size > 0;
  const cached = hasH264 && hasAac;

  if (!cached) {
    const tmpSuffix = '.tmp-' + process.pid + '-' + Date.now();
    const tmpH264 = h264Path + tmpSuffix;
    const tmpAac = aacPath + tmpSuffix;
    try {
      execFileSync(ffmpegBin, [...videoSpecArgs, tmpH264], {stdio: ['ignore', 'ignore', 'pipe']});
      execFileSync(ffmpegBin, [...audioSpecArgs, tmpAac], {stdio: ['ignore', 'ignore', 'pipe']});
      fs.renameSync(tmpH264, h264Path);
      fs.renameSync(tmpAac, aacPath);
    } finally {
      fs.rmSync(tmpH264, {force: true});
      fs.rmSync(tmpAac, {force: true});
    }
  }

  const parsedH264 = splitH264AccessUnits(fs.readFileSync(h264Path));
  const audioPayloads = Object.freeze(splitAdtsFrames(fs.readFileSync(aacPath)).map(stripAdtsHeader));

  return Object.freeze({
    cached,
    argsHash,
    h264Path,
    aacPath,
    sps: parsedH264.sps,
    pps: parsedH264.pps,
    videoAus: parsedH264.videoAus,
    audioPayloads,
  });
}

module.exports = {
  DEFAULT_CLIP_DURATION_SEC,
  CLIP_FPS,
  CLIP_SAMPLE_RATE,
  AAC_SAMPLES_PER_FRAME,
  resolveFfmpegBin,
  hasFfmpegAvailable,
  ensureCachedMediaClip,
  ensureCachedH264RtspClip,
};
