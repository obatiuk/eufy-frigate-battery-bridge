// @ts-check
// noinspection JSUnresolvedReference,NpmUsedModulesInstalled
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Public facade for per-session FFmpeg P2P Annex-B and HomeBase/direct RTSP pull decoders,
 * keyframe detection, and raw A/V packet ingestion.
 */
'use strict';

const {createProgressParserState, consumeDecoderProgressChunk} = require('../../infra/trace/codecs');
const {
  configureDecoderHooks,
  setDecoderStopHandler,
  buildScaleFilter,
  buildP2pDecoderArgs,
  buildP2pAudioDecoderArgs,
  findNalHeaderOffset,
  scanAnnexBNalMask,
  isKeyPacket,
  attachDecoderStreams,
  handleDecodedP2pFrame,
  handleP2pDecoderExit,
  appendAudioPcmChunk,
  flushDecoderInput,
  stopDecoder,
  onVideo,
  onAudio,
} = require('./p2p-decoder');
const {setRtspDropHandler, buildRtspDecoderArgs, handleDecodedRtspFrame, startRtspDecoder} = require('./rtsp-decoder');

module.exports = {
  configureDecoderHooks,
  setDecoderStopHandler,
  setRtspDropHandler,
  buildScaleFilter,
  buildP2pDecoderArgs,
  buildP2pAudioDecoderArgs,
  buildRtspDecoderArgs,
  findNalHeaderOffset,
  scanAnnexBNalMask,
  isKeyPacket,
  createProgressParserState,
  consumeDecoderProgressChunk,
  attachDecoderStreams,
  handleDecodedP2pFrame,
  handleDecodedRtspFrame,
  handleP2pDecoderExit,
  appendAudioPcmChunk,
  startRtspDecoder,
  flushDecoderInput,
  stopDecoder,
  onVideo,
  onAudio,
};
