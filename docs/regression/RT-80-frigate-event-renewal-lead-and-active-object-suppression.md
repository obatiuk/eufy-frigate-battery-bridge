# `RT-80`: Frigate Event Renewal Lead Gate & In-Progress Object Suppression

- **Scope:** `src/domain/camera/frigate-activity.js`, `src/domain/camera.js`,
  `src/services/orchestrator/housekeeping.js`, `AT-11`, `AT-12`, `AT-17`
- **Cause:** Two defects combined during extended live holds (`hold_secs=20`, `frigate_event_secs=20`) to flood Frigate
  with overlapping synthetic `data.type="api"` (`score=0`) events every `~8.5s`:
  1. `Camera.shouldExtendFrigateEvent()` checked only whether `wantUntil()` exceeded `evUntil + 5s`, without gating on
     remaining time before `evUntil`. Because `evaluateActiveHoldExtension()` polls `12s` before hold expiry and extends
     `motionUntil` by `+8..10s`, `wantUntil()` exceeded `evUntil + 5s` while `11-12s` still remained on `evUntil`,
     immediately creating another `20s` synthetic API event.
  2. `FrigateActivityTracker.evaluateEventsActivity()` collapsed in-progress real Frigate detections
     (`end_time === null`, `data.type="object"`) and recently-ended detections (`15s` occlusion tail) into a single
     `active` flag, so neither `evaluateActiveHoldExtension()` nor `tryUpgradeOrQueueFrigateEvent()` suppressed
     redundant synthetic renewals while Frigate already tracked an active real object covering the recording.
- **Fix:**
  1. Extended `FrigateActivityTracker.evaluateEventsActivity()` in `src/domain/camera/frigate-activity.js` to return
     `{active, hasInProgressObject, latestEventMs}` (true only when a non-synthetic event has no `end_time`), added
     `lastInProgressObjectAt` (reset in `resetForSession()`), `recordInProgressObjectState()`, and
     `hasInProgressObject()` (bounded by `DEFAULT_RECENT_FRIGATE_OBJECT_MS` so stale poll state cannot suppress
     indefinitely while ended objects clear immediately).
  2. Kept `Camera.shouldExtendFrigateEvent(now, liveFps, marginMs)` unchanged (`RT-20`), added pure queries
     `isFrigateEventRenewalDue(now, leadMs)` (`activeUntil === 0 || activeUntil - now <= leadMs`) and
     `hasInProgressFrigateObject(now)` in `src/domain/camera.js`, recorded `hasInProgressObject` on every
     `evaluateFrigateEventsActivity()` poll, and gated live renewals in `tryUpgradeOrQueueFrigateEvent()` on both the
     `<= 5s` lead window and `!hasInProgressFrigateObject(now)` (including post-`evUntil` suppression once the active
     live session has already dispatched its initial event), while preserving backfill playback extensions and immediate
     `AT-17` label upgrades and recognized person attachments.
  3. Gated `evaluateActiveHoldExtension()` in `src/services/orchestrator/housekeeping.js` on
     `cam.shouldExtendFrigateEvent(extNow) && cam.isFrigateEventRenewalDue(extNow) &&
!cam.hasInProgressFrigateObject(extNow)`, keeping `cam.shouldExtendFrigateEvent(extNow)` evaluated first with one
     argument.
