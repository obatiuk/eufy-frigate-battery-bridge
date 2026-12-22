# TODO

## Open

Work order inside each section is suggested priority. Follow strict TDD (`Red -> Green -> make check`) for every code
item and never weaken a locked `AT-*` test. Cite functions and classes, not line numbers (they drift); find them with
`grep`.

## Experimental Feature Re-Evaluation

- [ ] Re-evaluate experimental stuck-spotlight (`light`) management (`track_stuck_spotlight`, default `false`;
      `IdleRadioGuard.hasStuckLightPastGrace`, `housekeeping.js` stuck-spotlight watchdog, `AT-10`, `RT-20`): determine
      whether Eufy telemetry can reliably distinguish wedged spotlights from manual or scheduled lighting toggles, and
      decide whether to refine, graduate, or remove it.
