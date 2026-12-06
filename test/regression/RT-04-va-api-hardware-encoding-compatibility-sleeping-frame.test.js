/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-04: VA-API Hardware Encoding Compatibility & Sleeping Frame Sharpness
 * (docs/regression/RT-04-va-api-hardware-encoding-compatibility-sleeping-frame.md).
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {buildEncodeJpegArgs, buildDecodeJpegArgs} = require('../../src/overlay/snapshot-cache');
const {buildScaleFilter} = require('../../src/media/decoder');
const {buildVideoCodecArgs} = require('../../src/media/encoder');

describe('RT-04: VA-API Hardware Encoding Compatibility & Sleeping Frame Sharpness', () => {
  it(
    'RT-04: sets -bf 0 and VBR/QP-24 on h264_vaapi, -q:v 2 on cached JPEG snapshots, ' + 'and lanczos scaling filters',
    () => {
      // Regression: VA-API encoders reject B-frames by default on newer Mesa drivers, default to VBR 2500k/3500k
      // with Constant QP (-qp 24) fallback, and use -q:v 2 with lanczos scaling so cached JPEG snapshots stay sharp.
      const vaapiArgs = buildVideoCodecArgs('vaapi', '15');
      assert.equal(vaapiArgs[vaapiArgs.indexOf('-c:v') + 1], 'h264_vaapi');
      assert.equal(vaapiArgs[vaapiArgs.indexOf('-bf') + 1], '0');
      assert.equal(vaapiArgs[vaapiArgs.indexOf('-rc_mode') + 1], 'VBR');
      assert.equal(vaapiArgs[vaapiArgs.indexOf('-b:v') + 1], '2500k');
      assert.equal(vaapiArgs[vaapiArgs.indexOf('-maxrate') + 1], '3500k');
      const vaapiCqpArgs = buildVideoCodecArgs('vaapi', '15', {vaapiCqpFallback: true});
      assert.equal(vaapiCqpArgs[vaapiCqpArgs.indexOf('-qp') + 1], '24');

      const encodeJpegArgs = buildEncodeJpegArgs('/config/cache/last_cam.jpg');
      assert.equal(encodeJpegArgs[encodeJpegArgs.indexOf('-q:v') + 1], '2');

      const decodeJpegArgs = buildDecodeJpegArgs('/config/cache/last_cam.jpg');
      assert.match(decodeJpegArgs[decodeJpegArgs.indexOf('-vf') + 1], /flags=lanczos/);
      assert.match(buildScaleFilter(true), /flags=lanczos/);
      assert.match(buildScaleFilter(false), /flags=lanczos/);
    }
  );
});
