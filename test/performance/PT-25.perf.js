// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-25: 64ms audio tick (AudioQueue append + consume).
 */
'use strict';

const {createLiveP2pCamera} = require('./helpers/fixtures');

const PCM_POOL_MULTIPLIER = 3;
const PCM_SAMPLE_FILL_BYTE = 0x2a;
const PCM_APPEND_BASE_BYTES = 1_100;
const PCM_APPEND_JITTER_MASK = 7;
const BYTES_PER_SAMPLE = 2;
const DOWNLOAD_MAX_AUDIO_SECS = 120;

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-25',
  title: '64ms audio tick (AudioQueue append + consume)',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: 400,
  iterations: 500,
  setup: () => {
    const {RATE, AUDIO_CHUNK, SILENCE} = require('../../src/infra/config');
    const live = createLiveP2pCamera({theme: 'minimal', withFirstFrame: true});
    const pcmPool = Buffer.alloc(AUDIO_CHUNK * PCM_POOL_MULTIPLIER, PCM_SAMPLE_FILL_BYTE);
    return {
      cam: live.cam,
      pcmPool,
      chunkBytes: AUDIO_CHUNK,
      silence: SILENCE,
      maxLiveBytes: RATE * BYTES_PER_SAMPLE,
      maxDownloadBytes: RATE * BYTES_PER_SAMPLE * DOWNLOAD_MAX_AUDIO_SECS,
      nonSilenceConsumed: 0,
    };
  },
  run: (
    /**
     * @type {{
     *   cam: import('../../src/domain/camera').Camera,
     *   pcmPool: Buffer,
     *   chunkBytes: number,
     *   silence: Buffer,
     *   maxLiveBytes: number,
     *   maxDownloadBytes: number,
     *   nonSilenceConsumed: number,
     * }}
     */ ctx,
    /** @type {number} */ i
  ) => {
    if ((i & 1) === 0) {
      ctx.cam.appendAudioChunk(
        ctx.pcmPool.subarray(0, PCM_APPEND_BASE_BYTES + (i & PCM_APPEND_JITTER_MASK)),
        ctx.maxLiveBytes,
        ctx.maxDownloadBytes
      );
    }
    const chunk = ctx.cam.consumeAudioChunk(ctx.chunkBytes, ctx.silence);
    if (chunk !== ctx.silence) {
      ctx.nonSilenceConsumed++;
    }
  },
});

module.exports = {SCENARIO};
