# `RT-87`: Eufy SDK Nested `dev.state` Telemetry & Empty PTZ Preset Slots

- **Scope:** `src/adapters/eufy/eufy-sdk/sdk-telemetry.js`, `src/adapters/eufy/eufy-sdk/sdk-ptz.js`, `AT-10`
- **Cause:** Live `ha-eufy-sdk-bridge 0.8.0` nests runtime telemetry under `dev.state` (with grouped `decodedState`,
  schema-array `device.properties`, and alias keys `systemVersion`, `workingMode`, `recordDuration`, and
  `recordAutoStop`), while reporting empty PTZ slots in `preset.list` with `raw.enable: 0`. Previously,
  `normalizeSdkDeviceProperties()` copied object-shaped `state` directly (overwriting scalar `deviceState` parsing and
  ignoring nested telemetry and aliases), and `parseSdkPresetList()` treated disabled `raw.enable: 0` slots as saved
  presets.
- **Fix:** Skipped `decodedState`, `decodedProperties`, and object-shaped `state` in `copyUnwrappedProperties()`,
  merged plain-object `rawDeviceOrProps.state` before `props`/`properties`, added `workingMode`, `recordDuration`,
  `recordAutoStop`, and `systemVersion` to `SDK_TRACKED_PROPERTY_NAMES` and alias mappings (without guessing unverified
  `powerSourceInfo.power_source` enums), and skipped disabled `preset.list` entries via `isDisabledPresetEntry()`.
