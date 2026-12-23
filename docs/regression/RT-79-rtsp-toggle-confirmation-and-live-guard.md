# `RT-79`: RTSP Toggle Confirmation, Initial Sync Latch & Established-Live Guard

- **Scope:** `src/services/eufy/ws-telemetry.js`, `src/services/eufy/ws-station-recovery.js`,
  `src/services/orchestrator/wake.js`, `AT-05`, `AT-08`, `AT-12`
- **Cause:** Four defects combined after `RT-70` during `HomeBase` `RTSP` wake retries on slow `P2P` links:
  1. `cycleRtspStreamProperty()` returned immediately once `device.set_property(rtspStream=true)` resolved in `< 1ms`,
     even though `eufy-security-ws`'s `device.isRTSPStreamEnabled()` cache stayed `false` for `~1-3s` until `HomeBase`
     `P2P` confirmed, causing `device.start_rtsp_livestream` to reject with `RTSPPropertyNotEnabledError`.
  2. `syncCameraRtspProperties()` never latched `rtspEnabledChecked` when initial telemetry already reported
     `rtspStream=true`, so immediate stale reads during a toggle triggered duplicate `rtspStream=true` writes.
  3. The `RTSPPropertyNotEnabledError` fallback in `startRtspStream()` retried after a fixed `500ms` pause without
     confirming `rtspStream=true`, failing a second time `~500ms` later on slow `HomeBase` confirmations.
  4. `prepareRtspWakeAttempt()` and `startRtspStream()` did not re-check `session.isEstablishedRtsp()` after async
     `await`s (`getStationTransition`, `awaitPendingRtspToggle`, `ensureStationConnected`, `cycleRtspStreamProperty`,
     and fallback settle), allowing a stale retry to toggle `rtspStream=false` or re-call `start_rtsp_livestream` on an
     already-live stream and flap `[STREAMING_LIVE]` <-> `[WAKING_RTSP]`.
- **Fix:**
  1. Added per-serial toggle-in-flight tracking (`setRtspToggleInFlight` / `isRtspToggleInFlight`, auto-clearing on
     WebSocket close or rotation), event-driven `property changed` (`rtspStream=true`) wakeups, and
     `waitForRtspStreamEnabled()` (`0ms` fast-path when `device.get_properties` already confirms `true` or omits
     `rtspStream`, otherwise bounded `500ms` poll steps up to `3000ms` racing against `property changed` and abort
     predicates) in `src/services/eufy/ws-telemetry.js`. Latched `cam.setRtspPropertyChecked(true)` when
     `rtspStream === true` on `cam.supportsRtspPull()` cameras while suppressing auto-enable writes during active
     toggles or confirmation waits.
  2. Guarded `cycleRtspStreamProperty()` in `src/services/eufy/ws-station-recovery.js` with `setRtspToggleInFlight`,
     awaited `waitForRtspStreamEnabled()` after re-enable (resetting `rtspEnabledChecked` if re-enable or confirmation
     fails), and re-checked `!attempt.isCurrent() || session.isEstablishedRtsp()` across `prepareRtspWakeAttempt()`,
     `ensureRtspUrlAfterWakeStart()`, and `refreshMissingRtspUrlOnStart()`.
  3. Guarded `startRtspStream()` in `src/services/orchestrator/wake.js` against established live sessions at entry and
     after every async `await`, and updated `RTSPPropertyNotEnabledError` recovery to confirm `rtspStream=true` under
     `setRtspToggleInFlight` (resetting `rtspEnabledChecked` if unconfirmed) before retrying
     `device.start_rtsp_livestream`.
