# `RT-93`: Eufy SDK HomeBase RTSP Re-Wake & Retry Recovery

- **Scope:** `src/adapters/eufy/eufy-sdk/index.js`, `src/adapters/eufy/eufy-sdk/sdk-telemetry.js`,
  `src/domain/camera/stream-session.js`, `src/session/housekeeping.js`, `AT-05`, `AT-08`, `AT-12`
- **Cause:** `EufySdkPlatform.startRtspStream()`, `prepareRtspWake()`, and `ensureRtspUrl()` all returned early once
  `cam.getRtspUrl()` was cached, and `stopRtspStream()` was a no-op. When HomeBase 3 closed `/liveN` mid-session
  (`404 Stream Not Found`), retries sent zero RPCs while `evaluateRtspHealth()` logged
  `re-sending start_rtsp_livestream` until the `25s` `error/rtsp-wake-timeout` fired.
- **Fix:** Added deduplicated `rtspStream` (`false -> true`) cycling with a `500 ms` settle pause and `finally`
  re-enable guard (blocking racing auto-enable writes and skipping hybrid direct RTSP cameras) on retry 1 and
  `error/rtsp-wake-timeout`, forced `device.rtspUrl` refresh on retries, and passed an adapter-accurate `retryAction`
  string from `housekeeping.js` into `evaluateRtspHealth()`.
