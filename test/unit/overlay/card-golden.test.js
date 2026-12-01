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
const {CARD_VARIANTS, digestCardFrames} = require('../../helpers/card-frames');

const THEMES = ['minimal', 'glance', 'pebbles', 'hud', 'none'];
const POSITIONS = ['bottom-left', 'top-right', 'center'];

/**
 * SHA-1 of the concatenated frames, recorded from the pre-renderer-extraction implementation.
 *
 * @type {Record<string, string>}
 */
const GOLDEN_DIGESTS = {
  'minimal/bottom-left/unknown': 'd6d95d505bcd3da8a6b38304e90532ea5b18a244',
  'minimal/bottom-left/healthy': 'd14e627a0b3916de14f7925390604060f28be3a2',
  'minimal/bottom-left/critical': 'b5cee1b8e311f565b663fba9019ff32bb013c408',
  'minimal/top-right/unknown': '615de83270438cca05a6c833dbc0f5fa63179a3e',
  'minimal/top-right/healthy': 'c4fd211e7c9b75b5d1ad1d64097744bc6a79b642',
  'minimal/top-right/critical': 'ad334702a587f0441695c597d47527e14e60fea5',
  'minimal/center/unknown': '3441058b601673b86310a53ee546d519487d2b5a',
  'minimal/center/healthy': 'ab45e26f7c7665187870a3004925d87fc39cb99a',
  'minimal/center/critical': 'a96670f48d68a57f9f33ba0b130ce8073488c256',
  'glance/bottom-left/unknown': 'e02414137718c4a84a152d5cdbd89e12a24ded2b',
  'glance/bottom-left/healthy': '88a45f7fe1e68b56bde1f2c6bcaa5279670256ed',
  'glance/bottom-left/critical': '240376a944e958af5898a745691ad2fc29579963',
  'glance/top-right/unknown': 'e479753c1a10a6d164ebe670353b5eafdb809bef',
  'glance/top-right/healthy': 'ddb0b4e65461b792e39ccf6f3a7261b7072d9f00',
  'glance/top-right/critical': '740540c81cf94e3921b5f3082df14df6ffe00ddb',
  'glance/center/unknown': '9973a79622dd0402e15e5e1d9d81a338f1200a4b',
  'glance/center/healthy': '6f7950552b4a81d8ef835b4e2e91c209bd6cc184',
  'glance/center/critical': '30819356450375b8a99e21c61739633929b57b8f',
  'pebbles/bottom-left/unknown': 'e4654faed0a0f280d593b7a66f1cc4fe05c0999d',
  'pebbles/bottom-left/healthy': '438689523b849b2b477d69d59281c69903ff2332',
  'pebbles/bottom-left/critical': '8c053d3d70b56f63146a0ba8d262d950431efa5b',
  'pebbles/top-right/unknown': '0bcaac8e4d5968ba6a3c698a3e9ee134debfc79a',
  'pebbles/top-right/healthy': 'a3b3e4907888f9b7981f73811eef9f80a110f25e',
  'pebbles/top-right/critical': 'ae5380de076bcf0c942011aafd93d75fa3ff58f0',
  'pebbles/center/unknown': '37153261d63d5d2353a8a2033dd4201218a23bd9',
  'pebbles/center/healthy': 'ef0f5d5f5a466d856b44383114b83b57e27ed4a1',
  'pebbles/center/critical': '570ee9b7ddd26fd4a7a381648758a9412444c355',
  'hud/bottom-left/unknown': '96af7622285e7d7918c4a1b1fbf504db508279f5',
  'hud/bottom-left/healthy': 'f46f0bb6af39ee2163eafbd06ef584aaf8341de3',
  'hud/bottom-left/critical': '9fb18d1abde7df0cac8889810452892b89855c79',
  'hud/top-right/unknown': 'f1a335a44166fdd3f5ec7bfd50028026d7b508cd',
  'hud/top-right/healthy': 'ff445cc20c857ff9ede985c039a6b1f673b6d862',
  'hud/top-right/critical': 'd24bd8d6fc014844732a7fd94707cbebf736d018',
  'hud/center/unknown': '644f8bef2e9ebab7262b1902d2af7e2b14db95c5',
  'hud/center/healthy': '5b6203548a14127572fb4c0dbb2df0597b866ab9',
  'hud/center/critical': 'a41db0e2c129b43ebb5464cc7fd07193d4c464e1',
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
