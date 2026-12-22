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

## Experimental Feature Re-Evaluation

- [ ] Re-evaluate experimental stuck-spotlight (`light`) management (`track_stuck_spotlight`, default `false`;
      `IdleRadioGuard.hasStuckLightPastGrace`, `housekeeping.js` stuck-spotlight watchdog, `AT-10`, `RT-20`): determine
      whether Eufy telemetry can reliably distinguish wedged spotlights from manual or scheduled lighting toggles, and
      decide whether to refine, graduate, or remove it.
