/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Unit tests for ManagedTimer and computeBackoffMs (src/domain/timers.js): unref'd one-shot and
 * repeating timer lifecycle, node:test mock.timers compatibility, bounded exponential backoff with
 * jitter, and codebase-wide timer/backoff consolidation.
 */
'use strict';

const {describe, it, mock, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {REPO_ROOT} = require('../../helpers/test-env');
const {ManagedTimer, computeBackoffMs} = require('../../../src/domain/timers');
const {computeWsReconnectDelayMs} = require('../../../src/services/eufy/ws-transport');

afterEach(() => {
  mock.timers.reset();
});

/**
 * Recursively lists `.js` files below `dir` as forward-slash paths relative to `REPO_ROOT`.
 *
 * @param {string} dir - Directory to scan.
 * @returns {string[]}
 */
function listSrcJsFiles(dir) {
  return fs.readdirSync(dir, {withFileTypes: true}).flatMap((entry) => {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return listSrcJsFiles(abs);
    }
    return entry.name.endsWith('.js') ? [path.relative(REPO_ROOT, abs).split(path.sep).join('/')] : [];
  });
}

/**
 * Strips JS block and line comments before scanning source text for raw timer primitives.
 *
 * @param {string} src - Raw JavaScript source text.
 * @returns {string}
 */
function stripJsComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
}

describe('ManagedTimer (src/domain/timers.js)', () => {
  it(
    'arms one-shot timeouts via after(), unrefs handles, clears prior handles, ' + 'and supports re-arming inside fn',
    () => {
      // Verify: after(ms, fn) clears any active timer before arming, marks isActive() false before invoking fn so
      // re-entrant after() calls inside fn stay active, and clear() cancels pending callbacks idempotently.
      mock.timers.enable({apis: ['setTimeout']});
      const timer = new ManagedTimer();
      assert.equal(timer.isActive(), false);
      assert.equal(timer.getHandle(), null);

      /** @type {string[]} */
      const events = [];
      timer.after(100, () => events.push('stale'));
      assert.equal(timer.isActive(), true);
      assert.notEqual(timer.getHandle(), null);

      // Re-arming before expiry cancels the earlier handle.
      timer.after(250, () => {
        events.push('active:' + String(timer.isActive()));
        timer.after(150, () => {
          events.push('rearmed:' + String(timer.isActive()));
        });
      });

      mock.timers.tick(249);
      assert.equal(events.length, 0);
      mock.timers.tick(1);
      assert.deepEqual(events, ['active:false']);
      assert.equal(timer.isActive(), true, 're-entrant after() inside callback must remain armed');

      mock.timers.tick(150);
      assert.deepEqual(events, ['active:false', 'rearmed:false']);
      assert.equal(timer.isActive(), false);
      assert.equal(timer.getHandle(), null);

      // clear() cancels an armed timer and is a safe no-op when already idle.
      timer.after(50, () => {
        events.push('cancelled');
      });
      assert.equal(timer.isActive(), true);
      timer.clear();
      assert.equal(timer.isActive(), false);
      timer.clear();
      mock.timers.tick(500);
      assert.deepEqual(events, ['active:false', 'rearmed:false']);
    }
  );

  it('arms repeating intervals via every(), switches cleanly between timeout and interval, and adopts handles', () => {
    // Verify: ManagedTimer imported before mock.timers.enable dispatches to mocked setInterval/clearInterval at call
    // time, unrefs handles when available, tolerates handles without unref(), and supports adopt(handle|null).
    mock.timers.enable({apis: ['setTimeout', 'setInterval']});
    const timer = new ManagedTimer();
    let ticks = 0;

    timer.after(40, () => {
      ticks += 100;
    });
    // Replacing a pending timeout with every() cancels the timeout and runs the interval.
    timer.every(100, () => {
      ticks += 1;
    });
    assert.equal(timer.isActive(), true);

    mock.timers.tick(350);
    assert.equal(ticks, 3);
    assert.equal(timer.isActive(), true);

    // Replacing an active interval with after() clears the interval cleanly.
    timer.after(80, () => {
      ticks += 10;
    });
    mock.timers.tick(300);
    assert.equal(ticks, 13);
    assert.equal(timer.isActive(), false);

    // adopt() unrefs when available, tolerates plain handles without .unref(), and clears on null.
    let unrefCalls = 0;
    const rawHandle = /** @type {ReturnType<typeof setTimeout>} */ (
      /** @type {unknown} */ ({
        unref() {
          unrefCalls += 1;
        },
      })
    );
    timer.adopt(rawHandle);
    assert.equal(unrefCalls, 1);
    assert.equal(timer.isActive(), true);
    assert.equal(timer.getHandle(), rawHandle);

    const bareHandle = /** @type {ReturnType<typeof setTimeout>} */ (/** @type {unknown} */ ({id: 7}));
    timer.adopt(bareHandle);
    assert.equal(timer.isActive(), true);
    assert.equal(timer.getHandle(), bareHandle);

    timer.adopt(null);
    assert.equal(timer.isActive(), false);
    assert.equal(timer.getHandle(), null);
  });

  it('tolerates custom global setTimeout/setInterval stubs that return handles without .unref()', () => {
    // Verify: ManagedTimer checks typeof handle.unref === 'function' and defers global timer lookups to call time.
    const origSetTimeout = global.setTimeout;
    const origClearTimeout = global.clearTimeout;
    /** @type {Array<{id: number, ms: number, fn: () => void}>} */
    const scheduled = [];
    /** @type {number[]} */
    const cleared = [];

    global.setTimeout = /** @type {typeof setTimeout} */ (
      /** @type {unknown} */ (
        (/** @type {() => void} */ fn, /** @type {number} */ ms) => {
          const entry = {id: scheduled.length + 1, ms: Number(ms) || 0, fn};
          scheduled.push(entry);
          return entry.id;
        }
      )
    );
    global.clearTimeout = /** @type {typeof clearTimeout} */ (
      (id) => {
        cleared.push(Number(id));
      }
    );

    try {
      const timer = new ManagedTimer();
      let ran = 0;
      timer.after(750, () => {
        ran += 1;
      });
      assert.equal(timer.isActive(), true);
      assert.equal(scheduled.length, 1);
      assert.equal(scheduled[0].ms, 750);

      timer.after(1500, () => {
        ran += 10;
      });
      assert.deepEqual(cleared, [1]);
      assert.equal(scheduled.length, 2);

      scheduled[1].fn();
      assert.equal(ran, 10);
      assert.equal(timer.isActive(), false);
    } finally {
      global.setTimeout = origSetTimeout;
      global.clearTimeout = origClearTimeout;
    }
  });
});

describe('computeBackoffMs (src/domain/timers.js)', () => {
  it(
    'computes deterministic bounded exponential backoff matching encoder, P2P decoder, ' + 'and RTSP decoder curves',
    () => {
      // Verify: deterministic backoff (no jitter) matches existing 3s->30s encoder, 1s->15s P2P, and 750ms->15s RTSP
      // schedules without invoking randomFn.
      let randomCalls = 0;
      const failIfCalled = () => {
        randomCalls += 1;
        return 0.5;
      };

      const encoderDelays = [0, 1, 2, 3, 4, 5].map((attempt) =>
        computeBackoffMs({baseMs: 3000, maxMs: 30000, attempt, randomFn: failIfCalled})
      );
      assert.deepEqual(encoderDelays, [3000, 6000, 12000, 24000, 30000, 30000]);

      const p2pDelays = [0, 1, 2, 3, 4, 5].map((attempt) =>
        computeBackoffMs({baseMs: 1000, maxMs: 15000, attempt, randomFn: failIfCalled})
      );
      assert.deepEqual(p2pDelays, [1000, 2000, 4000, 8000, 15000, 15000]);

      const rtspDelays = [0, 1, 2, 3, 4, 5, 6].map((attempt) =>
        computeBackoffMs({baseMs: 750, maxMs: 15000, attempt, randomFn: failIfCalled})
      );
      assert.deepEqual(rtspDelays, [750, 1500, 3000, 6000, 12000, 15000, 15000]);
      assert.equal(randomCalls, 0);
    }
  );

  it('computes initial additive jitter and centered proportional jitter clamped to [baseMs, maxMs]', () => {
    // Verify: jittered backoff preserves exact computeWsReconnectDelayMs bounds across attempts 0..8 and edge inputs.
    /** @param {number} attempt @param {number} randVal */
    const wsPolicy = (attempt, randVal) =>
      computeBackoffMs({
        baseMs: 10000,
        maxMs: 60000,
        factor: 2,
        attempt,
        initialJitterMs: 400,
        jitterRatio: 0.2,
        randomFn: () => randVal,
      });

    assert.equal(wsPolicy(0, 0), 10000);
    assert.equal(wsPolicy(0, 0.5), 10200);
    assert.equal(wsPolicy(0, 1), 10400);
    assert.equal(wsPolicy(-3, -5), 10000);
    assert.equal(wsPolicy(0, 9), 10400);

    assert.equal(wsPolicy(1, 0), 16000);
    assert.equal(wsPolicy(1, 0.5), 20000);
    assert.equal(wsPolicy(1, 1), 24000);

    assert.equal(wsPolicy(2, 0), 32000);
    assert.equal(wsPolicy(2, 1), 48000);

    assert.equal(wsPolicy(8, 0), 48000);
    assert.equal(wsPolicy(8, 1), 60000);

    for (const attempt of [0, 1, 2, 3, 6]) {
      for (const sample of [0, 0.25, 0.5, 0.75, 1]) {
        assert.equal(
          wsPolicy(attempt, sample),
          computeWsReconnectDelayMs(attempt, () => sample)
        );
      }
    }

    // Custom factor, omitted maxMs, and proportional jitter on attempt 0 when initialJitterMs is omitted.
    assert.equal(computeBackoffMs({baseMs: 500, maxMs: 5000, factor: 3, attempt: 2}), 4500);
    assert.equal(computeBackoffMs({baseMs: 1200, attempt: 4}), 1200);
    assert.equal(computeBackoffMs({baseMs: 1000, maxMs: 5000, attempt: 0, jitterRatio: 0.2, randomFn: () => 1}), 1200);
  });

  it('consolidates raw timer .unref()/clear* calls and exponential backoff math into src/domain/timers.js', () => {
    // Verify: no production file outside src/domain/timers.js manually calls .unref(), clearTimeout(),
    // clearInterval(), or setInterval(), and exponential retry formulas route through computeBackoffMs().
    const srcFiles = listSrcJsFiles(path.join(REPO_ROOT, 'src')).sort();
    const rawTimerOffenders = [];

    for (const rel of srcFiles) {
      if (rel === 'src/domain/timers.js') {
        continue;
      }
      let code = stripJsComments(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
      if (rel === 'src/services/mask-ui.js') {
        // Strip embedded browser <script> string payload; still scan all Node.js server code in mask-ui.js.
        code = code.replace(/'<script>'[\s\S]*?'<\/script>'/, "''");
      }
      if (/\.unref\s*\(/.test(code)) {
        rawTimerOffenders.push(rel + ' (.unref)');
      }
      if (/\b(?:clearTimeout|clearInterval|setInterval)\s*\(/.test(code)) {
        rawTimerOffenders.push(rel + ' (clearTimeout/clearInterval/setInterval)');
      }
      if (rel !== 'src/config/constants.js' && /\bsetTimeout\s*\(/.test(code)) {
        rawTimerOffenders.push(rel + ' (setTimeout)');
      }
    }
    assert.deepEqual(rawTimerOffenders, []);

    for (const backoffConsumer of [
      'src/services/eufy/ws-transport.js',
      'src/media/encoder.js',
      'src/media/decoder.js',
    ]) {
      const code = stripJsComments(fs.readFileSync(path.join(REPO_ROOT, backoffConsumer), 'utf8'));
      assert.equal(code.includes('computeBackoffMs('), true, backoffConsumer + ' must use computeBackoffMs()');
      assert.equal(code.includes('**'), false, backoffConsumer + ' must not inline ** exponential backoff math');
    }
  });
});
