// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Hardware acceleration encoder codec selection, fallback heuristics, and reason strings.
 */
'use strict';

const {HWACCEL_MODES} = require('../../infra/config');
const {log} = require('../../infra/logger');
const {FfmpegArgsBuilder} = require('../../infra/ffmpeg-args');

/** @typedef {import("../../domain/camera").Camera} Camera */

const HWACCEL_FAIL_WINDOW_MS = 5000;
const HWACCEL_FALLBACK_RESTART_MS = 1000;
const HWACCEL_FAILURE_STDERR_REGEX = new RegExp(
  [
    'vaapi',
    'qsv',
    'nvenc',
    'v4l2m2m',
    'hwupload',
    'init_hw_device',
    '/dev/dri',
    'libva',
    'cuda',
    '\\bmfx\\b',
    'AVHW(?:Device|Frames)Context',
    'Device creation failed',
    'Function not implemented',
  ].join('|'),
  'i'
);
const HWACCEL_FALLBACK_REASONS = Object.freeze({
  VAAPI_VBR_UNSUPPORTED: 'vaapi_vbr_unsupported',
  VAAPI_CQP_FAILED: 'vaapi_cqp_failed',
  VAAPI_FAILED: 'vaapi_failed',
  QSV_FAILED: 'qsv_failed',
  NVENC_FAILED: 'nvenc_failed',
  V4L2M2M_FAILED: 'v4l2m2m_failed',
  GENERIC_HWACCEL_FAILED: 'hwaccel_failed',
});
/** @type {Readonly<Record<string, string>>} */
const HWACCEL_FALLBACK_REASON_BY_MODE = Object.freeze({
  [HWACCEL_MODES.VAAPI]: HWACCEL_FALLBACK_REASONS.VAAPI_FAILED,
  [HWACCEL_MODES.QSV]: HWACCEL_FALLBACK_REASONS.QSV_FAILED,
  [HWACCEL_MODES.NVENC]: HWACCEL_FALLBACK_REASONS.NVENC_FAILED,
  [HWACCEL_MODES.V4L2M2M]: HWACCEL_FALLBACK_REASONS.V4L2M2M_FAILED,
});
const VAAPI_VBR_UNSUPPORTED_STDERR_REGEX = /rc_mode|rate control|VBR.*not supported|Constant QP/i;
const RTSP_NETWORK_STDERR_REGEX = /\[(?:rtsp|tcp)\b|Connection refused|Broken pipe/i;

/**
 * Builds the video encoder codec arguments for the requested hardware acceleration mode.
 *
 * @param {string} hwMode - Hardware acceleration mode ('vaapi', 'qsv', 'nvenc', 'v4l2m2m', or '').
 * @param {string} gop - Keyframe interval (GOP size) string.
 * @param {{
 *   width?: number,
 *   height?: number,
 *   fps?: number,
 *   vaapiCqpFallback?: boolean,
 * }} [codecOpts={}] - Optional canvas dimensions, target CFR frame rate, and VA-API Constant QP fallback flag.
 * @returns {readonly string[]}
 */
function buildVideoCodecArgs(hwMode, gop, codecOpts = {}) {
  return new FfmpegArgsBuilder().withH264Codec(hwMode, gop, codecOpts).build();
}

/**
 * Evaluates `< 5s` hardware encoder exits for two-tier `vaapi` (`VBR -> -qp 24 -> libx264`) or direct
 * `libx264` fallback, returning the restart delay in milliseconds when matched (`0` otherwise).
 *
 * @param {Camera} cam - Camera state object.
 * @param {string} hwMode - Active hardware acceleration mode (`vaapi`, `qsv`, `nvenc`, `v4l2m2m`, or `''`).
 * @param {{ uptimeMs: number, tail: string, errSummary: string }} failure - Exit timing and stderr diagnostics.
 * @returns {number} Restart delay in milliseconds when a fallback transition was latched, otherwise `0`.
 */
function tryFallbackHwaccelEncoder(cam, hwMode, failure) {
  if (!hwMode || failure.uptimeMs >= HWACCEL_FAIL_WINDOW_MS) {
    return 0;
  }
  const frames = cam.getFrames();
  const isVaapiVbrUnsupported =
    hwMode === HWACCEL_MODES.VAAPI &&
    !frames.isVaapiCqpFallback() &&
    VAAPI_VBR_UNSUPPORTED_STDERR_REGEX.test(failure.tail);
  if (isVaapiVbrUnsupported) {
    frames.enableVaapiCqpFallback(HWACCEL_FALLBACK_REASONS.VAAPI_VBR_UNSUPPORTED);
    log.warn(
      cam,
      'hwaccel (vaapi) VBR rate control unsupported (' +
        (failure.errSummary || 'rate control rejected') +
        '), retrying with Constant QP (-qp 24)'
    );
    return HWACCEL_FALLBACK_RESTART_MS;
  }
  const isSecondVaapiExit =
    hwMode === HWACCEL_MODES.VAAPI && frames.isVaapiCqpFallback() && !RTSP_NETWORK_STDERR_REGEX.test(failure.tail);
  if (!isSecondVaapiExit && !HWACCEL_FAILURE_STDERR_REGEX.test(failure.tail)) {
    return 0;
  }
  const fallbackReason = isSecondVaapiExit
    ? HWACCEL_FALLBACK_REASONS.VAAPI_CQP_FAILED
    : HWACCEL_FALLBACK_REASON_BY_MODE[hwMode] || HWACCEL_FALLBACK_REASONS.GENERIC_HWACCEL_FAILED;
  frames.disableHwaccel(fallbackReason);
  log.warn(
    cam,
    'hwaccel (' + hwMode + ') encoder failed (' + failure.errSummary + '), falling back to software libx264'
  );
  return HWACCEL_FALLBACK_RESTART_MS;
}

module.exports = {
  buildVideoCodecArgs,
  tryFallbackHwaccelEncoder,
};
