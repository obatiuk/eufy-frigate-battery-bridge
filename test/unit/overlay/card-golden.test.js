/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Golden pixel digests for every status card theme (src/overlay/*): the asleep, waking, busy, idle-overlay, live, and
 * backfill frames of each theme, position, and telemetry scenario must stay byte-identical across renderer refactors.
 */
'use strict';

const {describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../../helpers/test-env');
const {CARD_VARIANTS, digestCardFrames} = require('../helpers/card-frames');

const THEMES = ['minimal', 'glance', 'pebbles', 'hud', 'none'];
const POSITIONS = ['bottom-left', 'top-right', 'center'];

/**
 * SHA-1 of the concatenated frames, recorded from the pre-renderer-extraction implementation.
 *
 * @type {Record<string, string>}
 */
const GOLDEN_DIGESTS = {
  'minimal/bottom-left/unknown': '82c33de8bed1f75b13e35de7cea3a26cb48fbbf9',
  'minimal/bottom-left/healthy': '925ca1dcfdcddba6fc84e3f25dd73fe456cf0ae8',
  'minimal/bottom-left/critical': '76ce001bc231975c75d4fbcd0a055573cd819ef8',
  'minimal/top-right/unknown': '9061e04069b3443c2907a542fe76b0459c208a6e',
  'minimal/top-right/healthy': '9c32df1d5c7518fb66c155975581c637b4742a82',
  'minimal/top-right/critical': '0f3778e1c438a9166e755a201d552f544b84a8ce',
  'minimal/center/unknown': 'f561892a449f12ff6e3f14c11feb5b1708ecbacb',
  'minimal/center/healthy': 'de05536ab6f0c2831d5dffcf1ffb7eee0b636ae0',
  'minimal/center/critical': '1c967937a1c7fd372f12460dd9bdbc57a4966fa4',
  'glance/bottom-left/unknown': '4d872954584d69c518dab8fb3b812e8833f82a39',
  'glance/bottom-left/healthy': 'aa8750da0a0b99f07a0f30abea544d3bdb196022',
  'glance/bottom-left/critical': '1e0b20963449548489a7abca2c76532af0f82ca6',
  'glance/top-right/unknown': 'ae013eeceb0addcc1971fbb163b7353ba94ae57f',
  'glance/top-right/healthy': 'b5ab0ab8f5d46600c84894d1ae501deff7d4fec7',
  'glance/top-right/critical': '471873416f96df14794f817070e203d75ccc77a5',
  'glance/center/unknown': '566ae6f7bbba647c502dff27ce3ed1cba3bfa702',
  'glance/center/healthy': '864ed60903e2c0087185e8f0c7bc395da2fa73a2',
  'glance/center/critical': '01bfe4f9d9680c78918fe25bb5aabb3a330080d3',
  'pebbles/bottom-left/unknown': 'ece67f1097015fd23812cb652f2f136fb9304160',
  'pebbles/bottom-left/healthy': '2cc77d7e66be18e285be404491ed941db1374baf',
  'pebbles/bottom-left/critical': '9bcae1d26c305b489b8533c1ad813a294b8f6068',
  'pebbles/top-right/unknown': '0b3821bb7dbcbe60692174eb355f28b10ec9b4bd',
  'pebbles/top-right/healthy': 'e6dac00edc0b9d6d25385b681b40cf109fb0fe9b',
  'pebbles/top-right/critical': 'b176bd53a1c1339ccd74497f13d26375e4029018',
  'pebbles/center/unknown': '4f2951286081d677e94e3d4b699e26d9cc2f3c39',
  'pebbles/center/healthy': 'c03e27d0cc16884c48d5919d784e703a6497b05f',
  'pebbles/center/critical': 'aab1d689b3c2a133e3e77dea44641b7d1951d48e',
  'hud/bottom-left/unknown': 'b7b16bcca99e19845392b55d7c0ad61c1cceb27f',
  'hud/bottom-left/healthy': 'c2e7973e8f20c7f70fbd13b623041391eca2d4a4',
  'hud/bottom-left/critical': 'b4165914d2bf126741967f032c2fdbfde19781a0',
  'hud/top-right/unknown': '79282bcb125ad149e7dbc9454679bd5ee362daac',
  'hud/top-right/healthy': 'c263c14338b347a5101fc12e58e701e2690dc7ca',
  'hud/top-right/critical': 'ff4990d271bd0b4626e6d02376034f22e52d815f',
  'hud/center/unknown': '7d534c48766d16aaa1f95fb297d4ac9c73db13c0',
  'hud/center/healthy': '60549fec6b4f701fc4f6ee84175cfa71fea8004f',
  'hud/center/critical': 'd03a99a45a2388be26dd41583c4ee884e1722e2b',
  'none/bottom-left/unknown': '375aff24489f22cf55d04632ed99e45b2438246c',
  'none/bottom-left/healthy': '375aff24489f22cf55d04632ed99e45b2438246c',
  'none/bottom-left/critical': '375aff24489f22cf55d04632ed99e45b2438246c',
  'none/top-right/unknown': '375aff24489f22cf55d04632ed99e45b2438246c',
  'none/top-right/healthy': '375aff24489f22cf55d04632ed99e45b2438246c',
  'none/top-right/critical': '375aff24489f22cf55d04632ed99e45b2438246c',
  'none/center/unknown': '375aff24489f22cf55d04632ed99e45b2438246c',
  'none/center/healthy': '375aff24489f22cf55d04632ed99e45b2438246c',
  'none/center/critical': '375aff24489f22cf55d04632ed99e45b2438246c',
};

describe('Status card golden frames', () => {
  for (const theme of THEMES) {
    it('renders byte-identical frames for the "' + theme + '" theme', () => {
      // Verify: every position and telemetry scenario of the theme still renders the recorded pixels.
      /** @type {Record<string, string>} */
      const actual = {};
      for (const position of POSITIONS) {
        for (const variant of Object.keys(CARD_VARIANTS)) {
          const key = theme + '/' + position + '/' + variant;
          actual[key] = digestCardFrames(theme, position, variant);
        }
      }
      const expected = Object.fromEntries(
        Object.entries(GOLDEN_DIGESTS).filter(([key]) => key.startsWith(theme + '/'))
      );
      assert.deepEqual(actual, expected);
    });
  }
});
