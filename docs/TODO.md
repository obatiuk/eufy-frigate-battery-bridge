# TODO

## Open

Work order inside each section is suggested priority. Follow strict TDD (`Red -> Green -> make check`) for every code
item and never weaken a locked `AT-*` test. Cite functions and classes, not line numbers (they drift); find them with
`grep`.

- [ ] Decide whether to implement passive startup snapshot seeding for `eufy-sdk` only via `GET /last-screen/<sn>`
      (`last-live-<sn>.jpg`, strictly passive, `x-saved-at` ISO timestamp, `404` until watched once). Evaluation
      result: `eufy-security-ws` has no safe passive equivalent (`properties.picture` is banned by `RT-02`/`AT-18`
      because station-cached thumbnails leak across cameras on the same HomeBase); do not use `GET /event-image/<sn>`
      (triggers P2P queries, no timestamp) or `GET /snapshot/<sn>?mode=stored` (no timestamp, may call
      `cam.snapshotStored()`). Before implementing, decide whether seeded `last-live-<sn>.jpg` frames should suppress
      `startup_snapshot` wakes or seed PTZ/privacy-mask reference frames despite possible stale angle or lower
      resolution; if approved, keep `/healthz` non-blocking (`RT-45`), add an optional `EufyPlatform` capability and
      method returning bounded JPEG bytes plus `takenAtMs`, skip non-Eufy cameras and missing/older timestamps, honor
      `sleep_screen: "snapshot"`, never overwrite once a live frame arrives, and validate/decode via
      `src/infra/snapshot-cache.js` atomic temp-file writes.

## Deferred

- [ ] Drop temporary local `ha-eufy-sdk-bridge` (`device.rtspUrl`) and `@mega-yfue/eufy-sdk 0.6.0` (`PTZ_ROTATE`
      unanswered, HomeBase `3` `/zx/hdd_data0/` fallback) patches once upstream releases ship fixes; verify
      `powerSourceInfo.power_source` enum semantics if upstream documents `6445`.

## Experimental Feature Re-Evaluation

- [ ] Re-evaluate experimental stuck-spotlight (`light`) management (`track_stuck_spotlight`, default `false`;
      `IdleRadioGuard.hasStuckLightPastGrace`, `housekeeping.js` stuck-spotlight watchdog, `AT-10`, `RT-20`): determine
      whether Eufy telemetry can reliably distinguish wedged spotlights from manual or scheduled lighting toggles, and
      decide whether to refine, graduate, or remove it.
