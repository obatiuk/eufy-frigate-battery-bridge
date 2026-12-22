// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * PT-23: pollViewers (6 cams, 2 recorders each).
 */
'use strict';

const {createSixCameraTopology} = require('./helpers/fixtures');

const RECORDER_PORT_BASE = 40_000;
const EXTRA_RECORDER_ID = 90;
const HTTP_STATUS_OK = 200;

/**
 * Builds one synthetic go2rtc internal Frigate recorder consumer entry.
 *
 * @param {number} index - Unique consumer index.
 * @returns {Readonly<{
 *   id: number,
 *   format_name: string,
 *   protocol: string,
 *   remote_addr: string,
 *   user_agent: string,
 * }>}
 */
function buildRecorderConsumer(index) {
  return Object.freeze({
    id: index + 1,
    format_name: 'rtsp',
    protocol: 'rtsp+tcp',
    remote_addr: '127.0.0.1:' + (RECORDER_PORT_BASE + index),
    user_agent: 'FFmpeg Frigate/0.18',
  });
}

/** @type {import('./helpers/fixtures').PerfScenarioSpec} */
const SCENARIO = Object.freeze({
  id: 'PT-23',
  title: 'pollViewers (6 cams, 2 recorders each)',
  group: 'in-memory',
  kind: 'in-memory',
  warmup: 200,
  iterations: 200,
  isAsync: true,
  setup: () => {
    const {pollViewers} = require('../../src/adapters/go2rtc/viewers');
    const {cams} = createSixCameraTopology({postWake: false});

    /** @type {Record<string, unknown>} */
    const streams = {};
    for (let i = 0; i < cams.length; i++) {
      const camName = cams[i].getName();
      streams[camName] = {
        producers: [{url: 'rtsp://127.0.0.1:8554/' + camName}],
        consumers: [buildRecorderConsumer(i * 2), buildRecorderConsumer(i * 2 + 1)],
      };
    }
    streams.other_a = {
      producers: [{url: 'rtsp://127.0.0.1:8554/other_a'}],
      consumers: [buildRecorderConsumer(EXTRA_RECORDER_ID)],
    };
    streams.other_b = {
      producers: [{url: 'rtsp://127.0.0.1:8554/other_b'}],
      consumers: [],
    };

    const serializedStreams = JSON.stringify(streams);
    const stubbedResponse = /** @type {Response} */ (
      /** @type {unknown} */ ({
        ok: true,
        status: HTTP_STATUS_OK,
        json: async () => streams,
        text: async () => serializedStreams,
      })
    );
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async () => stubbedResponse;

    const ctx = {
      cams,
      pollViewers,
      prevFetch,
      triggerCalls: 0,
      hooks: {
        isShuttingDown: () => false,
        fetchAllCameraTelemetry: async () => {},
        stopCam() {},
        triggerCam() {
          ctx.triggerCalls++;
        },
        onPushFrame() {},
        onSeedOfflineSnapshots() {},
      },
    };
    return ctx;
  },
  run: (
    /**
     * @type {{
     *   cams: import('../../src/domain/camera').Camera[],
     *   pollViewers: typeof import('../../src/adapters/go2rtc/viewers').pollViewers,
     *   hooks: import('../../src/adapters/go2rtc/viewers').PollViewersHooks,
     * }}
     */ ctx
  ) => ctx.pollViewers(ctx.cams, ctx.hooks),
  teardown: (/** @type {{ prevFetch: typeof globalThis.fetch }} */ ctx) => {
    globalThis.fetch = ctx.prevFetch;
  },
});

module.exports = {SCENARIO};
