# `RT-82`: Idempotent P2P Stop, External P2P Adoption & Station Reconnect Timer

- **Scope:** `src/services/orchestrator/wake.js`, `src/services/orchestrator/event-router.js`, `src/domain/camera.js`,
  `AT-01`, `AT-02`, `AT-05`, `AT-06`, `AT-13`
- **Cause:** Three concurrency and lifecycle defects affected `HomeBase` `P2P` coordination:
  1. `enqueueStopStationTeardown()` unconditionally sent `device.stop_livestream` after awaiting `inFlightStart`, so
     overlapping `startLivestream()` + `stop()` emitted `2` `device.stop_livestream` RPCs when
     `callStartLivestreamGuarded()` had already stopped a late start (or when `already_running` stopped before cancel),
     and emitted a spurious `device.stop_livestream` when `startLivestream()` aborted before sending
     `device.start_livestream`.
  2. `tryAdoptExternalP2pWake()` and `Camera.adoptExternalP2pWake()` did not check whether a sibling camera on the same
     `HomeBase` station already held an active `P2P` live or in-transfer backfill slot, allowing concurrent `P2P`
     sessions on one station when an external `'livestream started'` event arrived.
  3. `handleStationEvent()` created an untracked `new ManagedTimer()` on station `'connect'`, leaving pending
     telemetry refresh timers uncancelled across subsequent `'connect'`, `'close'` / `'connection error'`, and
     shutdown.
- **Fix:**
  1. Tracked per-attempt `{stoppedByGuard, abortedPreRpc}` outcomes in a `WeakMap` inside
     `src/services/orchestrator/wake.js`. `callStartLivestreamGuarded()` returns `stoppedByGuard`, `startLivestream()`
     marks `abortedPreRpc` on pre-RPC cancellation and `stoppedByGuard` after the `already_running` stop, and
     `enqueueStopStationTeardown()` skips `device.stop_livestream` when either flag is set while preserving the `250ms`
     settle delay whenever a stop RPC was actually sent.
  2. Added `Camera.findStationP2pOccupant()` and an optional `allCams` check in `Camera.adoptExternalP2pWake()` in
     `src/domain/camera.js`, using `isOccupyingStationP2pChannel()` so parallel `RTSP`, draining backfill tails, and
     other stations remain unblocked. Updated `tryAdoptExternalP2pWake()` and `handleLivestreamStarted()` in
     `src/services/orchestrator/event-router.js` to refuse adoption with one `[WARN]` log line and skip bogus
     `eufy_late_start` stops when a sibling owns the slot.
  3. Replaced the untracked timer in `src/services/orchestrator/event-router.js` with a per-station `ManagedTimer` map
     cancelled on subsequent `'connect'`, `'close'` / `'connection error'`, `onEvent()` while shutting down, and the
     exported `clearStationReconnectTimers()` helper.
