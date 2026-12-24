# `RT-96`: Eufy SDK Attempt-0 RTSP Stream Cycle

- **Scope:** `src/adapters/eufy/eufy-sdk/index.js`, `src/adapters/eufy/eufy-sdk/sdk-telemetry.js`, `AT-05`, `AT-08`,
  `AT-12`
- **Cause:** Because `ha-eufy-sdk-bridge` has no `start_rtsp_livestream` RPC, `EufySdkPlatform.startRtspStream()` only
  called `device.rtspUrl` on attempt 0 and deferred cycling `rtspStream` (`false -> true`) until retry 1 at `10s`.
  Every HomeBase RTSP wake (including warm wakes) received `404 Stream Not Found` for `10s` before starting `9-12s`
  after the retry-1 cycle (`~20-22s` total).
- **Fix:** Returned `EufyActionResult` from `cycleSdkRtspStreamProperty()`, cycled `rtspStream` (`false -> true`) and
  refreshed `device.rtspUrl` once on attempt 0 of each wake wave (`sessionId:rewakeCount`) when ready and non-direct,
  skipped redundant retry-1 cycling when attempt 0 already succeeded for that wave (clearing the latch on failure so
  retry 1 can recover), and kept hybrid direct-RTSP cameras untouched.
