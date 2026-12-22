// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Eufy HomeBase backfill download event handlers: download start readiness, stale download
 * cancellation, and inbound download video/audio packet forwarding through the media port.
 */
'use strict';

const {STREAM_MODES} = require('../infra/config');
const {log} = require('../infra/logger');
const {getRecordingSource, getMedia} = require('./context');

/** @typedef {import("../domain/camera").Camera} Camera */
/** @typedef {import("./context").EufyEventPayload} EufyEventPayload */

/**
 * @param {Camera} cam - Camera domain instance.
 * @param {EufyEventPayload} e - Event payload.
 */
function handleDownloadVideoData(cam, e) {
  const session = cam.getSession();
  if (session.isCurrent(session.getId(), STREAM_MODES.DOWNLOAD)) {
    getMedia().onVideo(cam, e);
  }
}

/**
 * @param {Camera} cam - Camera domain instance.
 * @param {EufyEventPayload} e - Event payload.
 */
function handleDownloadAudioData(cam, e) {
  const session = cam.getSession();
  if (session.isCurrent(session.getId(), STREAM_MODES.DOWNLOAD)) {
    getMedia().onAudio(cam, e);
  }
}

/**
 * @param {Camera} cam - Camera domain instance.
 */
function handleDownloadStarted(cam) {
  const session = cam.getSession();
  const sessionId = session.getId();
  if (!session.isCurrent(sessionId, STREAM_MODES.DOWNLOAD)) {
    const recordingSource = getRecordingSource();
    if (recordingSource !== null) {
      void recordingSource.cancelDownload(cam);
    }
    return;
  }
  session.markP2pStreamReady(Date.now(), false);
  log.debug(cam, 'eufy clip download started (session=' + sessionId + ')');
}

module.exports = {
  handleDownloadVideoData,
  handleDownloadAudioData,
  handleDownloadStarted,
};
