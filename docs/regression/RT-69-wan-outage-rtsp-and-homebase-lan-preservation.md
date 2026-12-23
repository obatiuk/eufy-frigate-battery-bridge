# `RT-69`: WAN-Outage Direct RTSP Continuity & HomeBase LAN Preservation

- **Scope:** `src/app.js`, `src/services/orchestrator/housekeeping.js`, `src/services/eufy/ws-transport.js`,
  `src/services/eufy/ws-station-recovery.js`, `src/services/eufy/ws-telemetry.js`, `src/services/eufy-client.js`,
  `src/services/orchestrator/context.js`, `src/services/orchestrator/event-router.js`, `AT-05`, `AT-08`, `AT-17`,
  `AT-18`
- **Cause:** During an internet (`WAN`) outage while the local `LAN` remained healthy, five gaps degraded local direct
  `rtsp_url` cameras and local `HomeBase` `P2P`/`RTSP` operation:
  1. Initial `Frigate` motion/object mask sync only ran after `eufy-security-ws` finished initial telemetry, and
     periodic mask checks skipped Eufy-only configurations whenever `isWsReady()` was `false`.
  2. `ensureInitialDriverAndStationsConnected()` awaited `driver.connect`, stalling startup `station.connect` for up
     to `20s` when Eufy cloud login was unreachable.
  3. Non-timeout `driver.poll_refresh` errors such as `driver_not_connected` invoked `recoverDriverAndStations()`,
     which recycled already-connected `HomeBase` `LAN` sessions via `station.disconnect -> station.connect` and aborted
     before loading cached `device.get_properties` or marking initial telemetry loaded.
  4. Periodic unforced telemetry polls kept invoking `driver.poll_refresh` while the cloud driver was known offline,
     and skipping `driver.poll_refresh` could query stale cached `device.get_properties` for offline cameras.
  5. `eufy-security-ws` `driver` `disconnect`, `push disconnect`, and `push connect` events were unhandled, leaving
     cloud outage state untracked and cloud/push flaps invisible or noisy.
- **Fix:**
  1. Exported and invoked `syncStartupFrigateMasks(cams)` in `src/app.js` before `connectWs()` and ran
     `checkPeriodicMaskSync()` unconditionally in `src/services/orchestrator/housekeeping.js` (removing the
     `isWsReady() || hasRtspDirectCamera()` gate).
  2. Made startup `driver.connect` non-blocking in `ensureInitialDriverAndStationsConnected()` while preserving
     `driver.connect -> station.connect -> device.get_properties` order, and restricted `station.disconnect` recycling
     in `recoverDriverAndStations()` to timeout failures (`no_reply`) so non-timeout cloud errors preserve healthy
     `connected: true` `HomeBase` `LAN` `P2P` links.
  3. Added `cloudDriverOffline` tracking on `EufyWsSession` (`noteCloudDriverDisconnected()` /
     `noteCloudDriverConnected()`), loaded cached `device.get_properties` only for non-offline cameras when
     `driver.poll_refresh` fails with non-`no_reply` errors (preserving `wakeTimedOutOffline` per `RT-22`), marked
     initial telemetry loaded, and suppressed unforced `driver.poll_refresh` calls while the cloud driver is offline
     (while keeping offline cameras excluded from stale cached reads). Guarded `ws_closed` / `!isWsReady()` in
     `runTelemetryFetchPass()` and `fetchDevicePropertiesForCameras()` and reset `initialTelemetryLoaded` in
     `EufyWsSession.connect()` so WebSocket disconnects never latch `cloudDriverOffline` or fire
     `onInitialTelemetryLoaded` while disconnected. Added `clearPollRefreshCooldown()` on `EufyWsSession` and cleared
     the `60m` poll cooldown on non-timeout cloud poll failures and `cloudDriverOffline` `true -> false` transitions in
     `noteCloudDriverConnected()` so `< 60m` WAN recovery immediately dispatches `driver.poll_refresh`.
  4. Added `handleDriverEvent()` in `src/services/orchestrator/event-router.js` backed by `EpisodeLogGate` state in
     `src/services/orchestrator/context.js` to emit one `WARN` per `driver disconnect` / `push disconnect` outage
     episode, toggle `cloudDriverOffline`, refresh telemetry on `driver connect`, and log `push connect` recovery once.
- **Tests:** `test/regression/RT-69-wan-outage-rtsp-and-homebase-lan-preservation.test.js`,
  `test/unit/services/frigate-masks.test.js`, `test/unit/services/orchestrator/housekeeping.test.js`,
  `test/unit/services/eufy/ws-station-recovery.test.js`, `test/unit/services/eufy/ws-telemetry.test.js`,
  `test/unit/services/orchestrator/event-router.test.js`.
