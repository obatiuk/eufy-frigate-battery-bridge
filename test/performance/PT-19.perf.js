// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-19: Inbound WS video event (220 KB keyframe / 12 KB P-frame).
 */
'use strict';

const {createMockDecoderChild, createLiveP2pCamera} = require('./helpers/fixtures');

const GOP_FRAME_INTERVAL = 30;
const BYTES_PER_KB = 1024;
const KEYFRAME_BYTE_LEN = 220 * BYTES_PER_KB;
const PFRAME_BYTE_LEN = 12 * BYTES_PER_KB;
const ANNEXB_START_BYTE_3 = 0x01;
const HEVC_VPS_NAL_HEADER = 0x40;
const HEVC_TRAIL_R_NAL_HEADER = 0x02;
const NAL_SECOND_HEADER_BYTE = 0x01;
const PAYLOAD_START_OFFSET = 6;
const PAYLOAD_NONZERO_BIT = 0x80;
const PAYLOAD_LOW_MASK = 0x7f;
const VIDEO_FPS = 15;
const VIDEO_WIDTH = 1920;
const VIDEO_HEIGHT = 1080;

/**
 * Builds a serialized eufy-security-ws inbound JSON event frame containing a 220 KB Annex-B HEVC
 * keyframe (VPS NAL 32) or a 12 KB Annex-B HEVC P-frame ({type: "Buffer", data: [...]}).
 *
 * @param {string} serialNumber - Target camera serial number.
 * @param {boolean} isKeyframe - True for 220 KB keyframe, false for 12 KB P-frame.
 * @returns {string}
 */
function buildSerializedWsVideoEvent(serialNumber, isKeyframe) {
  const totalBytes = isKeyframe ? KEYFRAME_BYTE_LEN : PFRAME_BYTE_LEN;
  const data = new Array(totalBytes);
  data[0] = 0;
  data[1] = 0;
  data[2] = 0;
  data[3] = ANNEXB_START_BYTE_3;
  data[4] = isKeyframe ? HEVC_VPS_NAL_HEADER : HEVC_TRAIL_R_NAL_HEADER;
  data[5] = NAL_SECOND_HEADER_BYTE;
  for (let i = PAYLOAD_START_OFFSET; i < totalBytes; i++) {
    data[i] = (i & PAYLOAD_LOW_MASK) | PAYLOAD_NONZERO_BIT;
  }
  return JSON.stringify({
    type: 'event',
    event: {
      source: 'device',
      event: 'livestream video data',
      serialNumber,
      buffer: {type: 'Buffer', data},
      metadata: {
        videoCodec: 'H265',
        videoFPS: VIDEO_FPS,
        videoWidth: VIDEO_WIDTH,
        videoHeight: VIDEO_HEIGHT,
      },
    },
  });
}

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-19',
  title: 'Inbound WS video event (220 KB keyframe / 12 KB P-frame)',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: 60,
  iterations: 60,
  setup: () => {
    const {buildRealSessionPorts} = require('../helpers/session-ports');
    const {configureDecoderHooks, stopDecoder} = require('../../src/media/decoder');
    const {initOrchestrator, resetOrchestratorContext, onEvent} = require('../../src/session');

    const decoderStats = {videoPacketsWritten: 0};
    const mockSpawn = /** @type {typeof import('node:child_process').spawn} */ (
      /** @type {unknown} */ (() => createMockDecoderChild(decoderStats))
    );
    configureDecoderHooks({spawn: mockSpawn});

    const live = createLiveP2pCamera({theme: 'minimal', withFirstFrame: false});
    const serial = live.cam.getSerial();
    initOrchestrator([live.cam], new Map([[serial, live.cam]]), () => false, buildRealSessionPorts());

    return {
      cam: live.cam,
      decoderStats,
      keyframeJson: buildSerializedWsVideoEvent(serial, true),
      pframeJson: buildSerializedWsVideoEvent(serial, false),
      onEvent,
      stopDecoder,
      configureDecoderHooks,
      resetOrchestratorContext,
    };
  },
  run: (
    /**
     * @type {{
     *   keyframeJson: string,
     *   pframeJson: string,
     *   onEvent: typeof import('../../src/session').onEvent,
     * }}
     */ ctx,
    /** @type {number} */ i
  ) => {
    const rawJson = i % GOP_FRAME_INTERVAL === 0 ? ctx.keyframeJson : ctx.pframeJson;
    const decoded = JSON.parse(rawJson);
    ctx.onEvent(decoded.event);
  },
  teardown: (
    /**
     * @type {{
     *   cam: import('../../src/domain/camera').Camera,
     *   stopDecoder: typeof import('../../src/media/decoder').stopDecoder,
     *   configureDecoderHooks: typeof import('../../src/media/decoder').configureDecoderHooks,
     *   resetOrchestratorContext: typeof import('../../src/session').resetOrchestratorContext,
     * }}
     */ ctx
  ) => {
    ctx.stopDecoder(ctx.cam);
    ctx.configureDecoderHooks({spawn: null});
    ctx.resetOrchestratorContext();
  },
});

module.exports = {SCENARIO};
