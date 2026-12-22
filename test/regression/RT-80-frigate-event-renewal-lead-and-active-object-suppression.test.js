// Regression: RT-80 Frigate event renewal lead gate and in-progress object suppression.
// @ts-check
/**
 * Copyright (c) 2026 obatiuk
 * SPDX-License-Identifier: MIT
 *
 * Regression test for RT-80: Frigate Event Renewal Lead Gate & In-Progress Object Suppression
 * (docs/regression/RT-80-frigate-event-renewal-lead-and-active-object-suppression.md).
 */
'use strict';

const {afterEach, describe, it} = require('node:test');
const assert = require('node:assert/strict');

require('../helpers/test-env');
const {buildRealSessionPorts} = require('../helpers/session-ports');
const {installDefaultFetchStub} = require('../helpers/service-mocks');
const {FRAME} = require('../../src/infra/config');
const {Camera} = require('../../src/domain/camera');
const {frigateEvent} = require('../../src/adapters/frigate');
const {configureFrigateClientHooks, resetFrigateClientHooks} = require('../../src/adapters/frigate/client');
const {initOrchestrator, onEvent, runHousekeepingTick, stop} = require('../../src/session');

installDefaultFetchStub();

/**
 * Advances fake timers in small increments while draining microtasks between steps.
 *
 * @param {{ mock: { timers: { tick: (ms: number) => void } } }} t - Node test context with fake timers enabled.
 * @param {number} totalMs - Total milliseconds to advance.
 * @param {number} [stepMs=200] - Tick increment in milliseconds.
 */
async function advanceFakeClock(t, totalMs, stepMs = 200) {
  for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) {
    t.mock.timers.tick(Math.min(stepMs, totalMs - elapsed));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }
}

/**
 * Sets up a live RTSP camera with decoded video and files its initial Frigate event.
 *
 * @param {{ mock: { timers: { tick: (ms: number) => void } } }} t - Node test context with fake timers enabled.
 * @param {Camera} cam - Target camera instance.
 * @param {string} [initialEvent='motion detected'] - Initial Eufy trigger label.
 * @returns {Promise<Buffer>} Reusable decoded frame buffer.
 */
async function startLiveSessionWithInitialEvent(t, cam, initialEvent = 'motion detected') {
  const startNow = Date.now();
  const frameBuf = Buffer.alloc(FRAME, 0x44);
  cam.applyMotionTrigger(startNow, {
    reason: initialEvent,
    ms: cam.getEventHoldMs(),
    initiator: 'eufy-event',
    evPriority: initialEvent.includes('person') ? 200 : 10,
  });
  cam.queueEventBackfill(startNow, {
    eventName: initialEvent,
    personName: '',
    reason: initialEvent,
    evPriority: initialEvent.includes('person') ? 200 : 10,
    recordingActive: true,
  });
  cam.getBackfill().clearPending();
  cam.beginSession('rtsp', startNow, true);
  cam.markRtspFrameReceived(startNow + 200);
  cam.recordDecodedFrame(frameBuf, frameBuf, {now: startNow + 200, lastSeenHm: '12:00'});
  frigateEvent(cam, initialEvent, '');
  // Allow 600ms dispatch delay + 1000ms fast live snapshot wait + POST completion
  await advanceFakeClock(t, 1200, 200);
  cam.recordDecodedFrame(frameBuf, frameBuf, {now: Date.now(), lastSeenHm: '12:00'});
  await advanceFakeClock(t, 600, 200);
  return frameBuf;
}

afterEach(() => {
  resetFrigateClientHooks();
  initOrchestrator([], new Map(), () => false, buildRealSessionPorts());
});

describe('RT-80: Frigate Event Renewal Lead Gate & In-Progress Object Suppression', () => {
  it(
    'RT-80: suppresses duplicate synthetic Frigate events across 60s+ holds while Frigate tracks an ' +
      'in-progress real object',
    async (t) => {
      // Regression: evaluateActiveHoldExtension and mid-stream retriggers filed overlapping synthetic score=0 API
      // events every ~8.5s while Frigate was already tracking a real data.type="object" person event (end_time=null).
      const t0 = 1_800_000_000_000;
      t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: t0});

      const cam = new Camera({
        serial: 'T8161T0000000801',
        name: 'front_yard_rt80',
        mode: 'rtsp',
        hold_secs: 20,
        frigate_event_secs: 20,
        end_early: false,
        startup_snapshot: false,
      });
      cam.updateDiscoveredRtspConfig('T8030P0000000801', 'rtsp://192.0.2.80/live0');
      initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, buildRealSessionPorts());

      /** @type {Array<{ url: string, body: Record<string, unknown>, at: number }>} */
      const createdEvents = [];
      const origFetch = global.fetch;
      global.fetch = /** @type {typeof fetch} */ (
        async (url, opts = {}) => {
          const u = String(url);
          if (u.includes('/api/events/front_yard_rt80/') && u.endsWith('/create')) {
            createdEvents.push({
              url: u,
              body: JSON.parse(String(opts.body || '{}')),
              at: Date.now(),
            });
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                status: 200,
                async json() {
                  return {event_id: 'synth-rt80-' + createdEvents.length};
                },
              })
            );
          }
          if (u.includes('/api/events?cameras=front_yard_rt80')) {
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                status: 200,
                async json() {
                  return [
                    {
                      id: 'frigate-real-person-1',
                      label: 'person',
                      data: {type: 'object'},
                      start_time: (t0 + 1000) / 1000,
                      end_time: null,
                    },
                  ];
                },
              })
            );
          }
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return [];
              },
              async text() {
                return '';
              },
            })
          );
        }
      );

      try {
        configureFrigateClientHooks({
          onPushFrame: () => {},
          onEventPending: () => {},
          onEventCreated: () => {},
        });
        const frameBuf = await startLiveSessionWithInitialEvent(t, cam, 'person detected');
        assert.equal(createdEvents.length, 1, 'Initial bridge Frigate event must be filed once');

        // Run 65s of periodic housekeeping ticks while Frigate tracks an active in-progress real person object.
        for (let elapsed = 0; elapsed < 65_000; elapsed += 1000) {
          await advanceFakeClock(t, 1000, 250);
          cam.recordDecodedFrame(frameBuf, frameBuf, {now: Date.now(), lastSeenHm: '12:01'});
          runHousekeepingTick(Date.now());
          await Promise.resolve();
          await Promise.resolve();

          // Inject mid-stream Eufy re-triggers and RTSP livestream-started retriggers past initial evUntil (t0 + 21.6s)
          if (elapsed === 26_000 || elapsed === 44_000) {
            onEvent({
              source: 'device',
              event: 'person detected',
              serialNumber: cam.getSerial(),
              state: true,
            });
            onEvent({
              source: 'device',
              event: 'rtsp livestream started',
              serialNumber: cam.getSerial(),
            });
          }
        }

        assert.equal(cam.isSessionActive(), true, 'Active Frigate person object must keep live session extended');
        assert.equal(cam.getMotionUntil() > t0 + 65_000, true, 'Stream hold must extend past 65s');
        assert.equal(cam.hasInProgressFrigateObject(Date.now()), true);
        assert.equal(
          createdEvents.length,
          1,
          'Active in-progress real Frigate object must suppress all duplicate synthetic bridge events across 65s+'
        );
      } finally {
        global.fetch = origFetch;
        cam.getEventFiling().abort('test cleanup');
        stop(cam, 'cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
      }
    }
  );

  it(
    'RT-80: gates synthetic event renewals to <=5s before evUntil when Frigate reports no real object ' +
      'across a 60s hardware-held session',
    async (t) => {
      // Regression: with hold_secs=20, frigate_event_secs=20, and a 12s hold-extend window, every ~8.5s hold extension
      // exceeded evUntil by >5s while 11-12s remained on evUntil, filing 7-8 overlapping events in 60s instead of <=3.
      const t0 = 1_800_000_100_000;
      t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: t0});

      const cam = new Camera({
        serial: 'T8161T0000000802',
        name: 'back_yard_rt80',
        mode: 'rtsp',
        hold_secs: 20,
        frigate_event_secs: 20,
        end_early: false,
        startup_snapshot: false,
      });
      cam.updateDiscoveredRtspConfig('T8030P0000000802', 'rtsp://192.0.2.81/live0');
      initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, buildRealSessionPorts());

      /** @type {Array<{ at: number, duration: number, prevUntil: number }>} */
      const createdEvents = [];
      let lastFiledUntil = 0;
      const origFetch = global.fetch;
      global.fetch = /** @type {typeof fetch} */ (
        async (url, opts = {}) => {
          const u = String(url);
          if (u.includes('/api/events/back_yard_rt80/') && u.endsWith('/create')) {
            const body = JSON.parse(String(opts.body || '{}'));
            const now = Date.now();
            createdEvents.push({at: now, duration: Number(body.duration || 0), prevUntil: lastFiledUntil});
            lastFiledUntil = Math.max(lastFiledUntil, now + Number(body.duration || 0) * 1000);
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                status: 200,
                async json() {
                  return {event_id: 'synth-hw-' + createdEvents.length};
                },
              })
            );
          }
          if (u.includes('/api/events?cameras=back_yard_rt80')) {
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                status: 200,
                async json() {
                  return [
                    {
                      id: 'synth-hw-1',
                      label: 'motion',
                      source_type: 'api',
                      data: {type: 'api'},
                      start_time: t0 / 1000,
                      end_time: null,
                    },
                  ];
                },
              })
            );
          }
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return [];
              },
              async text() {
                return '';
              },
            })
          );
        }
      );

      try {
        configureFrigateClientHooks({
          onPushFrame: () => {},
          onEventPending: () => {},
          onEventCreated: () => {},
        });
        const frameBuf = await startLiveSessionWithInitialEvent(t, cam, 'motion detected');
        assert.equal(createdEvents.length, 1);

        // Keep Eufy hardware trigger active for 45s (sustaining a 60s+ live session via hold extensions) with no real
        // Frigate object detected. Verify no premature renewal happens at ~t0 + 12s when ~9-12s remain on evUntil.
        let eventsAt12s = -1;
        for (let elapsed = 0; elapsed < 60_000; elapsed += 1000) {
          await advanceFakeClock(t, 1000, 250);
          const now = Date.now();
          cam.recordDecodedFrame(frameBuf, frameBuf, {now, lastSeenHm: '12:02'});
          if (elapsed === 45_000) {
            cam.recordMotionCleared(now, {eventName: 'motion detected'});
          }
          runHousekeepingTick(now);
          await Promise.resolve();
          await Promise.resolve();
          if (elapsed === 10_000) {
            eventsAt12s = createdEvents.length;
          }
        }

        assert.equal(
          eventsAt12s,
          1,
          'Hold extension with ~10-12s remaining on evUntil must NOT file a premature renewal'
        );
        assert.equal(
          createdEvents.length >= 2 && createdEvents.length <= 3,
          true,
          'Expected 2-3 seamless Frigate events over a 60s hardware-held session, got ' + createdEvents.length
        );
        for (let i = 1; i < createdEvents.length; i++) {
          const ev = createdEvents[i];
          const remainingBeforeRenewal = ev.prevUntil - (ev.at - 600);
          assert.equal(
            remainingBeforeRenewal <= 5_000,
            true,
            'Renewal #' + i + ' queued too early with ' + remainingBeforeRenewal + 'ms still remaining on evUntil'
          );
          assert.equal(
            ev.at - createdEvents[i - 1].at >= 15_000,
            true,
            'Consecutive synthetic renewals must be spaced >= 15s apart'
          );
        }
      } finally {
        global.fetch = origFetch;
        cam.getEventFiling().abort('test cleanup');
        stop(cam, 'cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
      }
    }
  );

  it(
    'RT-80: resumes fallback synthetic renewal once a real Frigate object finishes (end_time !== null) ' +
      'and a Eufy trigger continues past evUntil',
    async (t) => {
      // Regression: suppression from an active Frigate object must clear immediately once end_time is populated so a
      // continuing Eufy hardware trigger resumes synthetic renewals inside the <=5s lead window.
      const t0 = 1_800_000_200_000;
      t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: t0});

      const cam = new Camera({
        serial: 'T8161T0000000803',
        name: 'side_gate_rt80',
        mode: 'rtsp',
        hold_secs: 20,
        frigate_event_secs: 20,
        end_early: false,
        startup_snapshot: false,
      });
      cam.updateDiscoveredRtspConfig('T8030P0000000803', 'rtsp://192.0.2.82/live0');
      initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, buildRealSessionPorts());

      /** @type {Array<Record<string, unknown>>} */
      let frigateEventsPayload = [
        {
          id: 'frigate-real-obj-2',
          label: 'person',
          data: {type: 'object'},
          start_time: (t0 + 1000) / 1000,
          end_time: null,
        },
      ];
      /** @type {Array<{ at: number }>} */
      const createdEvents = [];
      const origFetch = global.fetch;
      global.fetch = /** @type {typeof fetch} */ (
        async (url) => {
          const u = String(url);
          if (u.includes('/api/events/side_gate_rt80/') && u.endsWith('/create')) {
            createdEvents.push({at: Date.now()});
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                status: 200,
                async json() {
                  return {event_id: 'synth-resume-' + createdEvents.length};
                },
              })
            );
          }
          if (u.includes('/api/events?cameras=side_gate_rt80')) {
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                status: 200,
                async json() {
                  return frigateEventsPayload;
                },
              })
            );
          }
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return [];
              },
              async text() {
                return '';
              },
            })
          );
        }
      );

      try {
        configureFrigateClientHooks({
          onPushFrame: () => {},
          onEventPending: () => {},
          onEventCreated: () => {},
        });
        const frameBuf = await startLiveSessionWithInitialEvent(t, cam, 'person detected');
        assert.equal(createdEvents.length, 1);

        // Advance past initial evUntil (t0 + 21.6s) while the real Frigate object is still in progress: suppressed.
        for (let elapsed = 0; elapsed < 24_000; elapsed += 1000) {
          await advanceFakeClock(t, 1000, 250);
          cam.recordDecodedFrame(frameBuf, frameBuf, {now: Date.now(), lastSeenHm: '12:03'});
          runHousekeepingTick(Date.now());
          await Promise.resolve();
          await Promise.resolve();
        }
        assert.equal(cam.hasInProgressFrigateObject(Date.now()), true);
        assert.equal(createdEvents.length, 1, 'In-progress Frigate object must suppress renewal past initial evUntil');

        // Real Frigate object finishes (end_time populated 2s ago, still inside 15s recent tail) while Eufy hardware
        // trigger stays active -> hasInProgressFrigateObject clears immediately and renewal resumes.
        const endedAtSec = (Date.now() - 2000) / 1000;
        frigateEventsPayload = [
          {
            id: 'frigate-real-obj-2',
            label: 'person',
            data: {type: 'object'},
            start_time: (t0 + 1000) / 1000,
            end_time: endedAtSec,
          },
        ];

        for (let elapsed = 0; elapsed < 6000; elapsed += 1000) {
          await advanceFakeClock(t, 1000, 250);
          cam.recordDecodedFrame(frameBuf, frameBuf, {now: Date.now(), lastSeenHm: '12:04'});
          runHousekeepingTick(Date.now());
          await Promise.resolve();
          await Promise.resolve();
        }
        assert.equal(
          cam.hasInProgressFrigateObject(Date.now()),
          false,
          'Ended Frigate object must clear hasInProgressFrigateObject immediately'
        );
        assert.equal(
          createdEvents.length,
          2,
          'Fallback synthetic renewal must resume once real Frigate object ends and trigger continues past evUntil'
        );
      } finally {
        global.fetch = origFetch;
        cam.getEventFiling().abort('test cleanup');
        stop(cam, 'cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
      }
    }
  );

  it(
    'RT-80: preserves immediate label upgrades and recognized person attachments even when ' +
      'evUntil - now > 5s or a real Frigate object is in progress',
    async (t) => {
      // Regression: AT-17 companion upgrades (motion -> person and attaching recognized face "Alice") must bypass both
      // the 5s renewal lead gate and in-progress Frigate object suppression while redundant same-label repeats stay
      // suppressed.
      const t0 = 1_800_000_300_000;
      t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: t0});

      const cam = new Camera({
        serial: 'T8161T0000000804',
        name: 'porch_rt80',
        mode: 'rtsp',
        hold_secs: 20,
        frigate_event_secs: 20,
        end_early: false,
        startup_snapshot: false,
      });
      cam.updateDiscoveredRtspConfig('T8030P0000000804', 'rtsp://192.0.2.83/live0');
      initOrchestrator([cam], new Map([[cam.getSerial(), cam]]), () => false, buildRealSessionPorts());

      /** @type {Array<{ url: string, body: Record<string, unknown> }>} */
      const createdEvents = [];
      const origFetch = global.fetch;
      global.fetch = /** @type {typeof fetch} */ (
        async (url, opts = {}) => {
          const u = String(url);
          if (u.includes('/api/events/porch_rt80/') && u.endsWith('/create')) {
            createdEvents.push({url: u, body: JSON.parse(String(opts.body || '{}'))});
            return /** @type {Response} */ (
              /** @type {unknown} */ ({
                ok: true,
                status: 200,
                async json() {
                  return {event_id: 'synth-upgrade-' + createdEvents.length};
                },
              })
            );
          }
          return /** @type {Response} */ (
            /** @type {unknown} */ ({
              ok: true,
              status: 200,
              async json() {
                return [];
              },
              async text() {
                return '';
              },
            })
          );
        }
      );

      try {
        configureFrigateClientHooks({
          onPushFrame: () => {},
          onEventPending: () => {},
          onEventCreated: () => {},
        });
        const frameBuf = await startLiveSessionWithInitialEvent(t, cam, 'motion detected');
        assert.equal(createdEvents.length, 1);
        assert.equal(createdEvents[0].url.endsWith('/api/events/porch_rt80/motion/create'), true);

        // Frigate reports an active in-progress real person object while > 15s remain on evUntil.
        await advanceFakeClock(t, 3000, 250);
        const nowUpgrade = Date.now();
        cam.recordDecodedFrame(frameBuf, frameBuf, {now: nowUpgrade, lastSeenHm: '12:05'});
        assert.equal(
          cam.evaluateFrigateEventsActivity(
            [{id: 'real-obj-3', label: 'person', data: {type: 'object'}, end_time: null}],
            nowUpgrade
          ),
          true
        );
        assert.equal(cam.hasInProgressFrigateObject(nowUpgrade), true);
        assert.equal(cam.isFrigateEventRenewalDue(nowUpgrade), false);

        // 1. Companion "person detected" upgrades label ("motion" -> "person") immediately despite active object & >5s.
        frigateEvent(cam, 'person detected', '');
        assert.equal(cam.getEventFiling().getState(), 'queued');
        await advanceFakeClock(t, 1200, 200);
        assert.equal(createdEvents.length, 2);
        assert.equal(createdEvents[1].url.endsWith('/api/events/porch_rt80/person/create'), true);
        assert.equal(createdEvents[1].body.sub_label, undefined);

        // 2. Companion "identity person detected" ("Alice") attaches sub_label immediately despite active object & >5s.
        await advanceFakeClock(t, 2000, 250);
        const nowFace = Date.now();
        cam.recordDecodedFrame(frameBuf, frameBuf, {now: nowFace, lastSeenHm: '12:05'});
        cam.evaluateFrigateEventsActivity(
          [{id: 'real-obj-3', label: 'person', data: {type: 'object'}, end_time: null}],
          nowFace
        );
        frigateEvent(cam, 'identity person detected', 'Alice');
        assert.equal(cam.getEventFiling().getState(), 'queued');
        await advanceFakeClock(t, 1200, 200);
        assert.equal(createdEvents.length, 3);
        assert.equal(createdEvents[2].url.endsWith('/api/events/porch_rt80/person/create'), true);
        assert.equal(createdEvents[2].body.sub_label, 'Alice');

        // 3. Subsequent duplicate "person detected" (even after evUntil elapses) stays suppressed while object active.
        await advanceFakeClock(t, 24_000, 1000);
        const nowLate = Date.now();
        cam.recordDecodedFrame(frameBuf, frameBuf, {now: nowLate, lastSeenHm: '12:06'});
        cam.evaluateFrigateEventsActivity(
          [{id: 'real-obj-3', label: 'person', data: {type: 'object'}, end_time: null}],
          nowLate
        );
        const dupRes = cam.tryUpgradeOrQueueFrigateEvent('person', 'Alice', nowLate);
        assert.equal(dupRes.status, 'cooldown');
        assert.equal(createdEvents.length, 3);
      } finally {
        global.fetch = origFetch;
        cam.getEventFiling().abort('test cleanup');
        stop(cam, 'cleanup', {preemptedByViewer: false, initiator: 'bridge-test'});
      }
    }
  );
});
