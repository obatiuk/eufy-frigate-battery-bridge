// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Pure /api/wake status tokens, HTTP response builders, hold-duration clamping, target token matching, and station
 * P2P preemption initiator resolution for one Camera.
 */
'use strict';

const {STREAM_MODES} = require('../../infra/config');

const MS_PER_SECOND = 1000;
const DEFAULT_MIN_WAKE_SECS = 5;
const DIRECT_RTSP_WAKE_UNSUPPORTED_ERROR =
  'Direct rtsp_url camera connects automatically and does not support /api/wake';

const API_WAKE_STATUSES = Object.freeze({
  WAKING: 'waking',
  SCHEDULED: 'scheduled',
  EXTENDED: 'extended',
  BACKFILL: 'backfill',
  OFFLINE: 'offline',
  UNAVAILABLE: 'unavailable',
  UNSUPPORTED: 'unsupported',
});

/**
 * Builds a successful or scheduled `/api/wake` JSON response descriptor.
 *
 * @param {{ name: string, title: string, mode: string }} camMeta - Camera response metadata.
 * @param {string} status - Resulting wake status.
 * @param {{ durationMs: number, delayMs: number }} timing - Effective hold duration and pacing delay in ms.
 * @returns {Readonly<{
 *   camera: string,
 *   title: string,
 *   status: string,
 *   mode: string,
 *   hold_secs: number,
 *   delay_ms: number,
 * }>}
 */
function buildApiWakeResponse(camMeta, status, timing) {
  return Object.freeze({
    camera: camMeta.name,
    title: camMeta.title,
    status,
    mode: camMeta.mode,
    hold_secs: Math.round(timing.durationMs / MS_PER_SECOND),
    delay_ms: timing.delayMs,
  });
}

/**
 * Builds an error/skipped `/api/wake` JSON response descriptor.
 *
 * @param {{ name: string, title: string, mode: string }} camMeta - Camera response metadata.
 * @param {string} status - Non-wake status code.
 * @param {string} [error] - Human-readable reason explaining why wake did not proceed.
 * @returns {Readonly<{
 *   camera: string,
 *   title: string,
 *   status: string,
 *   mode: string,
 *   hold_secs: number,
 *   delay_ms: number,
 *   error: string,
 * }>}
 */
function buildApiWakeErrorResponse(camMeta, status, error = DIRECT_RTSP_WAKE_UNSUPPORTED_ERROR) {
  return Object.freeze({
    camera: camMeta.name,
    title: camMeta.title,
    status,
    mode: camMeta.mode,
    hold_secs: 0,
    delay_ms: 0,
    error,
  });
}

/**
 * Resolves the effective stream mode string for `/api/wake` responses.
 *
 * @param {string} activeMode - Current active session mode (or empty).
 * @param {boolean} rtspCapable - Whether the camera is RTSP-capable.
 * @returns {string}
 */
function resolveApiWakeMode(activeMode, rtspCapable) {
  return activeMode || (rtspCapable ? STREAM_MODES.RTSP : STREAM_MODES.P2P);
}

/**
 * Parses an explicit finite numeric duration in seconds from a number or non-blank numeric string.
 *
 * @param {unknown} rawDuration - Raw duration input from request body or query.
 * @returns {number|null}
 */
function parseExplicitWakeDurationSecs(rawDuration) {
  if (typeof rawDuration === 'number') {
    return Number.isFinite(rawDuration) ? rawDuration : null;
  }
  if (typeof rawDuration === 'string' && rawDuration.trim() !== '') {
    const parsed = Number(rawDuration);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Resolves the clamped hold duration in seconds for an external `/api/wake` request.
 *
 * @param {unknown} rawDuration - Optional explicit duration (seconds) from request body/query.
 * @param {{ maxMs: number, baseHoldMs: number, minSecs?: number }} bounds - Duration bounds.
 * @returns {number}
 */
function resolveApiWakeDurationSecs(rawDuration, bounds) {
  const minSecs = bounds.minSecs ?? DEFAULT_MIN_WAKE_SECS;
  const camMaxSecs = Math.round(bounds.maxMs / MS_PER_SECOND);
  const camHoldSecs = Math.round(bounds.baseHoldMs / MS_PER_SECOND);
  const explicitSecs = parseExplicitWakeDurationSecs(rawDuration);
  return explicitSecs !== null ? Math.max(minSecs, Math.min(camMaxSecs, explicitSecs)) : camHoldSecs;
}

/**
 * Returns true when a camera identity matches a target identifier token (by name, serial, or slugified title).
 *
 * @param {{ name: string, serial: string, title: string }} id - Camera identity strings.
 * @param {{ lowerToken: string, slugToken: string, slugifyFn: (str: string) => string }} query - Token matcher.
 * @returns {boolean}
 */
function matchesCameraToken(id, query) {
  return Boolean(
    String(id.name).toLowerCase() === query.lowerToken ||
    String(id.serial).toLowerCase() === query.lowerToken ||
    query.slugifyFn(id.name) === query.slugToken ||
    query.slugifyFn(id.title) === query.slugToken
  );
}

/**
 * Resolves the structured initiator tag when a candidate camera preempts an active camera on a station P2P slot.
 *
 * @param {{ selfMotion: boolean, curMotion: boolean, selfPrio: number, curPrio: number }} cmp - Motion and score pair.
 * @returns {string}
 */
function resolvePreemptInitiator(cmp) {
  if (!cmp.selfMotion) {
    return 'bridge-arbitrator/newer-viewer';
  }
  if (!cmp.curMotion) {
    return 'bridge-arbitrator/motion-over-viewer';
  }
  return cmp.selfPrio > cmp.curPrio ? 'bridge-arbitrator/higher-priority-event' : 'bridge-arbitrator/newer-motion';
}

/**
 * Resolves the structured preemption initiator tag between `selfCam` and `curCam` at `now`.
 *
 * @param {import('../camera').Camera} selfCam - Preempting candidate camera.
 * @param {import('../camera').Camera} curCam - Currently active camera.
 * @param {number} now - Current epoch timestamp in milliseconds.
 * @returns {string}
 */
function resolveCameraPreemptInitiator(selfCam, curCam, now) {
  const curCamSession = curCam.getSession();
  const session = selfCam.getSession();
  return resolvePreemptInitiator({
    selfMotion: session.isInMotion(now),
    curMotion: curCamSession.isInMotion(now),
    selfPrio: selfCam.getEffectivePriority(now),
    curPrio: curCam.getEffectivePriority(now),
  });
}

const CameraWakeResponses = Object.freeze({
  buildApiWakeResponse,
  buildApiWakeErrorResponse,
  resolveApiWakeMode,
  resolveApiWakeDurationSecs,
  matchesCameraToken,
  resolvePreemptInitiator,
  resolveCameraPreemptInitiator,
});

module.exports = {
  API_WAKE_STATUSES,
  buildApiWakeResponse,
  buildApiWakeErrorResponse,
  resolveApiWakeMode,
  resolveApiWakeDurationSecs,
  matchesCameraToken,
  CameraWakeResponses,
};
