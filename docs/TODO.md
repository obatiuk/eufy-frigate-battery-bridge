# TODO

## Open

Work order inside each section is suggested priority. Follow strict TDD (`Red -> Green -> make check`) for every code
item and never weaken a locked `AT-*` test. Cite functions and classes, not line numbers (they drift); find them with
`grep`.

- [Configuration](#configuration) - dedicated default and clamp constants in `BridgeConfigBuilder`

### Configuration

- [ ] Give global timer options dedicated default and max constants in `BridgeConfigBuilder` (low)
  - `BridgeConfigBuilder.withTimersAndArbitration()` (`src/config/builder.js`) borrows unrelated constants that happen
    to share values today (for example `DEFAULT_VIEW_MAX_SECS` and `MAX_HOLD_SECS` for `telemetry_poll_secs`,
    `MAX_EVENT_SECS` for `view_cooldown_secs`, `MAX_RECORDING_CLIP_SECS` for `backfill_delay_secs`, and
    `MAX_RETRIGGER_INTERVAL_SECS` for `snapshot_capture_delay_secs`), so changing one option's default or bound would
    silently alter another.
