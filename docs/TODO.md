# TODO

## Open

Work order inside each section is suggested priority. Follow strict TDD (`Red -> Green -> make check`) for every code
item and never weaken a locked `AT-*` test. Cite functions and classes, not line numbers (they drift); find them with
`grep`.

- [ ] Re-check PTZ `auto_park_home` handling on hybrid direct `RTSP` cameras (`cam.isRtspDirect()` with
      `cam.usesEufyPtz()` true and `cam.usesEufyWs()` false): `handlePtzSessionStopping` (`src/session/ptz.js`) calls
      `ptz.markPresetReached(homeToken, ...)` and returns `beforeStopRpc` without checking `cam.usesEufyWs()`, while
      `stop` (`src/session/wake.js`) runs `enqueueStopStationTeardown` (and `beforeStopRpc`) only when
      `cam.usesEufyWs()` is true. Today direct `RTSP` sessions do not hit natural stops (`hasExpiredLiveHold` returns
      `false` for `isRtspDirect` and `evaluateRtspDirectDrop` uses `error/` initiators); verify no future or edge-case
      non-error stop can silently skip the park RPC while updating preset state, and decide whether to guard
      `isNaturalStop` on `cam.usesEufyWs()`, dispatch `ptzGotoPreset` independently, or add idle auto-park for hybrid
      PTZ cameras.

- [ ] Evaluate seeding or refreshing cached snapshots (`/config/cache`) at startup from passive backend live frames
      (zero camera wake) when either no local snapshot exists or the backend image carries a capture timestamp strictly
      newer than the cached snapshot's `takenAtMs`. Verified `ha-eufy-sdk-bridge 0.8.0` routes (`src/http-routes.mjs`):
      use only `GET /last-screen/<sn>` (`last-live-<sn>.jpg`, strictly passive, returns `x-saved-at` ISO timestamp,
      `404` until watched once); do not use `GET /event-image/<sn>` (triggers `autoHealEventImage` P2P queries, no
      timestamp header), and note `GET /snapshot/<sn>?mode=stored` returns no timestamp header and may call
      `cam.snapshotStored()`. Still to verify: `eufy-security-ws` equivalent without waking cameras. Design notes to
      resolve: keep `/healthz` non-blocking (`RT-45`); add an optional `EufyPlatform` capability and method
      (`src/adapters/eufy/contract.js`) returning bounded JPEG bytes plus `takenAtMs`; never overwrite when timestamp
      is absent/unreliable or once a live frame arrives; honor `sleep_screen: "snapshot"` and skip non-Eufy cameras;
      validate/decode via `src/infra/snapshot-cache.js` atomic temp-file writes; decide whether seeded frames affect
      startup snapshot probing or PTZ/privacy-mask matching (stale angle or lower resolution).
- [ ] Drop temporary local `ha-eufy-sdk-bridge` (`device.rtspUrl`) and `@mega-yfue/eufy-sdk 0.6.0` (`PTZ_ROTATE`
      unanswered, HomeBase `3` `/zx/hdd_data0/` fallback) patches once upstream releases ship fixes; verify
      `powerSourceInfo.power_source` enum semantics if upstream documents `6445`.

## Experimental Feature Re-Evaluation

- [ ] Re-evaluate experimental stuck-spotlight (`light`) management (`track_stuck_spotlight`, default `false`;
      `IdleRadioGuard.hasStuckLightPastGrace`, `housekeeping.js` stuck-spotlight watchdog, `AT-10`, `RT-20`): determine
      whether Eufy telemetry can reliably distinguish wedged spotlights from manual or scheduled lighting toggles, and
      decide whether to refine, graduate, or remove it.
