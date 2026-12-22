// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Public facade for the persistent per-camera FFmpeg RTSP encoder pipeline.
 */
'use strict';

const {createEncoderProgressState, consumeEncoderProgressChunk} = require('../../infra/trace/progress-parser');
const {unpackEncStdinWriteRecord, unpackEncProgressRecord} = require('../../infra/trace/codecs');
const {buildVideoCodecArgs} = require('./hwaccel');
const {selectEncoderFrame, shouldWriteEncoderFrame, pushFrameToEncoder} = require('./frame-pump');
const {
  OFFLINE_SNAPSHOT_SEED_MS,
  configureEncoderHooks,
  buildEncoderArgs,
  stopEncoder,
  seedOfflineCameraSnapshot,
  seedOfflineCameraSnapshots,
  startEncoder,
  resumeOfflineEncoder,
} = require('./supervisor');
const {startMediaTickers, stopMediaTickers} = require('./tickers');

module.exports = {
  OFFLINE_SNAPSHOT_SEED_MS,
  configureEncoderHooks,
  createEncoderProgressState,
  consumeEncoderProgressChunk,
  unpackEncStdinWriteRecord,
  unpackEncProgressRecord,
  selectEncoderFrame,
  shouldWriteEncoderFrame,
  pushFrameToEncoder,
  buildVideoCodecArgs,
  buildEncoderArgs,
  stopEncoder,
  seedOfflineCameraSnapshot,
  seedOfflineCameraSnapshots,
  startEncoder,
  resumeOfflineEncoder,
  startMediaTickers,
  stopMediaTickers,
};
