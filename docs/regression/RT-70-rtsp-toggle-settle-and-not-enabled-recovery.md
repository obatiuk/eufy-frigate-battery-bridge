# `RT-70`: RTSP Property Toggle Settle & `RTSPPropertyNotEnabledError` Recovery

- **Scope:** `src/services/eufy/ws-station-recovery.js`, `src/services/eufy-client.js`,
  `src/services/orchestrator/wake.js`, `AT-05`, `AT-08`, `AT-12`
- **Cause:** Two defects combined during `HomeBase` `RTSP` wake retries and mid-session re-wakes on weak `Wi-Fi` links:
  1. `prepareRtspWakeAttempt()`, `refreshMissingRtspUrlOnStart()`, and `runRtspStopTeardown()` sent
     `setCameraProperty(cam, 'rtspStream', false)` immediately followed (`< 1ms` later) by
     `setCameraProperty(cam, 'rtspStream', true)`. Because `eufy-security-ws` queues `device.set_property`
     asynchronously onto `HomeBase` `UDP` `P2P` and resolves the JSON-RPC in `< 1ms`, back-to-back writes raced or
     reordered on `HomeBase`, leaving `rtspStream` disabled, and concurrent `/api/wake` refreshes could invoke
     `device.start_rtsp_livestream` while `rtspStream` was still `false`.
  2. When `device.start_rtsp_livestream` rejected with `RTSPPropertyNotEnabledError`, `startRtspStream()` logged at
     `DEBUG` and swallowed the failure until the `25s` `RTSP` wake timeout fired (`error/rtsp-wake-timeout`).
- **Fix:**
  1. Extracted `cycleRtspStreamProperty(cam)` and `awaitPendingRtspToggle(cam)` in
     `src/services/eufy/ws-station-recovery.js` (re-exported via `src/services/eufy-client.js` and reused in
     `runRtspStopTeardown()`). The helper deduplicates concurrent toggles per camera, waits `500ms`
     (`RTSP_TOGGLE_SETTLE_MS`) between `rtspStream=false` and `rtspStream=true`, always sends `rtspStream=true` in a
     `finally` block (clearing `rtspEnabledChecked` if WebSocket disconnects mid-pause or the re-enable write fails so
     reconnect telemetry sync and the next wake proactively re-enable RTSP), and blocks concurrent
     `prepareRtspWakeAttempt()` calls until the in-flight toggle finishes.
  2. Updated `startRtspStream()` in `src/services/orchestrator/wake.js` to detect `RTSPPropertyNotEnabledError` from
     `device.start_rtsp_livestream`, log a `WARN`, reset `rtspEnabledChecked`, re-enable `rtspStream=true`, wait
     `500ms` (`RTSP_ENABLE_RETRY_SETTLE_MS`), and retry `device.start_rtsp_livestream` once.
