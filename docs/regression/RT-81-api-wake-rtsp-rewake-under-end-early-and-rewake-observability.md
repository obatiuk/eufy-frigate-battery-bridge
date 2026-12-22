# `RT-81`: API Wake RTSP Re-Wake Under `end_early` & Re-Wake Observability

- **Scope:** `src/domain/camera/stream-session.js`, `src/domain/camera.js`, `src/services/orchestrator/event-router.js`,
  `AT-11`, `AT-12`
- **Cause:** Two defects affected `HomeBase` `RTSP` sessions with `end_early: true` and mid-session re-wake
  diagnostics:
  1. `Camera.shouldRewakeRtspOnDrop()` gated `activeMotionNeedsRewake` on `!this.shouldLetEufyDecideEnd()`, which is
     always `false` under `end_early: true`. External `/api/wake` triggers (`create_event: true`) have no Eufy hardware
     trigger in `hardwareTriggers` and no Frigate object yet on a cold wake, so any immediate `code=0` EOF or mid-hold
     hardware clip drop terminated a `60s` `api-wake` session early (after `0-2s` or `37s`). Extending an active
     `eufy-event` session via `/api/wake` also left `session.initiator` as `'eufy-event'`, so checking `initiator` alone
     could not cover mid-stream `api-wake` extensions.
  2. Both `StreamSession.prepareRtspRewake()` and `StreamSession.markRtspFrameReceived()` reset `restarts = 0`, so
     `SLEEP` summaries always reported `restarts=0` even after repeated mid-session `RTSP` re-wakes, while
     `handleRtspStreamDropped()` logged every `code=0` exit at `DEBUG`, hiding rapid (`< 5s`) or repeated re-wake loops
     at default `INFO` log level.
- **Fix:**
  1. Added `apiWakeHoldUntil` and `apiWakeTriggeredAt` tracking on `StreamSession` in
     `src/domain/camera/stream-session.js` (updated in `applyMotionHold()` only when `ctx.initiator === 'api-wake'`,
     never in `applyViewHold()` so `AT-12` view-only holds remain unchanged, and reset in `end()` rather than `begin()`
     because cold wakes run `applyMotionHold()` before `begin()`), plus `hasActiveApiWakeMotionHold(now)` honoring
     subsequent Eufy motion clears (`motionClearedAt > apiWakeTriggeredAt`). Added monotonic per-session `rewakeCount`
     (reset in `begin()` and `end()`, incremented in `prepareRtspRewake()`, exposed via `getRewakeCount()`, and appended
     as `, rewakes=N` in `formatSleepLog()` only when `N > 0`) and `isRapidRtspDrop(now, thresholdMs = 5000)`.
  2. Included `apiWakeMotionActive = this.session.hasActiveApiWakeMotionHold(now) && !maxReached` in
     `Camera.shouldRewakeRtspOnDrop()` in `src/domain/camera.js`, preserving `stream_max_secs` caps, `AT-11` hold
     extensions, and `AT-12` post-clear and view-only `api-wake` behavior.
  3. Updated `handleRtspStreamDropped()` in `src/services/orchestrator/event-router.js` to capture
     `isRapidRtspDrop(now)` before `beginRtspRewake()`, include `, rewakes=N` in the mid-session drop log line, and log
     at `INFO` whenever `code !== 0`, `isRapidDrop` (`< 5s`), or `rewakeCount >= 2` while keeping first non-rapid
     `code=0` rotations at `DEBUG`.
