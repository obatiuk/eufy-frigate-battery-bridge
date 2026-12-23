# Configuration and camera modes

Read when: changing `src/infra/config/*`, `deploy/config.*.yaml`, camera modes, timers, Power Manager sync, or
validation.
Related: [ACCEPTANCE.md](ACCEPTANCE.md) (`AT-05`, `AT-10`, `AT-12`, `AT-19`), [README.md](../README.md) configuration
reference, [config.schema.json](../deploy/config.schema.json).
Sync targets when adding, renaming, or changing any option default or bound: `src/infra/config/` (`constants.js`,
`BridgeConfigBuilder`, and `resolveCameraConfig()`),
[config.schema.json](../deploy/config.schema.json),
[config.example.minimal.yaml](../deploy/config.example.minimal.yaml),
[config.example.full.yaml](../deploy/config.example.full.yaml), and the configuration tables in
[README.md](../README.md) (`test/unit/infra/config/builder.test.js` enforces schema default parity).

## Camera Modes (`resolveCameraMode`) & Defensive Validation

When loading `config.yaml` (`BRIDGE_CONFIG`, default `/config/config.yaml` or `./config.yaml`), `loadConfigFile()`
parses YAML via `js-yaml`, expands `${ENV_VAR}` and `${ENV_VAR:-default}` (literal `$${...}`; fails once on unset,
malformed, or unclosed placeholders), and runs `validateConfig()` in one pass. Service endpoints
(`BRIDGE_EUFY_ADAPTER`, `EUFY_WS_*`, `EUFY_SDK_*`, `FRIGATE_*`, `GO2RTC_*`, `HA_WEBHOOK_URL`) and runtime settings
(`BRIDGE_LOG_LEVEL`, `BRIDGE_HTTP_PORT`, `BRIDGE_HTTP_TOKEN`, `BRIDGE_CACHE_DIR`, `BRIDGE_HWACCEL`,
`BRIDGE_HWACCEL_DEVICE`, `BRIDGE_TRACE_*`, `BRIDGE_MASK_MODEL_PATH`, `BRIDGE_MASK_DETECTOR_*`, `BRIDGE_VERSION`,
`BRIDGE_COMMIT`) come solely from environment variables via `resolveServiceEndpoints()` and `resolveRuntimeEnv()`. When
any camera uses Eufy, `BRIDGE_EUFY_ADAPTER` defaults to `"eufy-ws"` when omitted and no `EUFY_SDK_*` var is set (failing
startup if any `EUFY_SDK_*` var is set without `"eufy-sdk"`, and resolving `null` on direct `rtsp_url`-only configs);
only active vars validate (`EUFY_SDK_HOST`, `EUFY_SDK_PORT=3000`, `EUFY_SDK_URL`), inactive ones `[WARN]`, and
`/api/config` and `/api/status` expose `eufy_adapter`. Each camera runs through
`resolveCameraConfig(rawCam, bridgeDefaults)` to build immutable `CameraCapabilities` via
`resolveCameraCapabilities()`:

- `"auto"` (default): Uses HomeBase native `RTSP` (`rtspStreamUrl`) when supported by the camera (unless `use_rtsp:
false` is set), resolves to `"rtsp"` when explicit `rtsp_url` is configured, or uses live `P2P` otherwise, with
  automatic HomeBase clip backfill when busy or interrupted (default `hold_secs: 30`, `end_early: true`, or mirrored
  from Eufy hardware telemetry under `power_mode: "keep"`).
- `"rtsp"`: Uses HomeBase native `RTSP` (`useRtsp: true`, `alwaysBackfill: false`, default `hold_secs: 30`,
  `end_early: true`) auto-discovered via the active Eufy backend when `rtsp_url` is omitted. When explicit
  `rtsp_url` (`rtsp://` or `rtsps://`) is configured on an `"rtsp"` or `"auto"` camera (for Eufy Baby cameras such as
  Baby Monitor E20 `T8352` / E21 `T8354` or standalone `RTSP` cameras), the bridge pulls directly from `rtsp_url` and
  never queries the Eufy backend (`backfillDownloads: false`, `powerMode: null`, `streamingQuality: null`, `telemetry`
  disabled with `enabled: false`, `serial` optional when `name` is set, active streams flowing continuously with all
  session/hold/idle/viewer timeouts bypassed, and `validateConfig()` rejecting `rtsp_url` combined with `"p2p"`,
  `"backfill"`, or `"custom"`).
- `"p2p"`: Uses live `P2P` on events (`useRtsp: false`, `alwaysBackfill: false`, default `hold_secs: 30`,
  `end_early: true`).
- `"backfill"`: Battery-saver clip replay mode (`useRtsp: true` when supported, `alwaysBackfill: true`, default
  `hold_secs: 20`, `end_early: true`). **Never** wakes live `RTSP` or `P2P` on Eufy triggers or trigger-paired stream
  starts regardless of camera type; instead it queues a `BackfillJob` (Yellow `Waiting` / `card.busy`) so the camera
  saves its native clip (`t=0` pre-roll) to HomeBase 3 and sleeps, then replays the `.zxvideo` clip at `live_fps`
  (`15 fps`, `STREAM_MODES.DOWNLOAD`, Red `Backfill` / `FB` -> `B`) once activity clears. Pending backfill blocks
  single-camera Live View (`pollViewers`) and keeps `POST /api/wake/:cameras` in `IDLE` (`status: 'backfill'`). Live
  streaming runs only when no trigger or `BackfillJob` is active: (1) Frigate Live View (`pollViewers`), (2) `IDLE`
  `POST /api/wake/:cameras` (`wakeCameraExternal`, creating a Frigate event), or (3) a standalone `'livestream started'`
  event outside the `3s` post-sleep guard (Eufy app piggyback over `P2P`, stopping on `'livestream stopped'`). Active
  live sessions extend on `/api/wake` or motion (`status: 'extended'`).
- `"custom"`: Advanced per-camera tuning mode enabling `backfill_only` (`alwaysBackfill: true`, inheriting `20s` hold,
  `end_early: true`, and `backfillDownloads = true` when `backfill_only: true`), `power_mode: "custom"` (custom hardware
  clip controls `recording_clip_length`, `recording_end_early`, and `recording_retrigger_interval`), and raw integer
  `streaming_quality` (`0..10`), while falling back to `recording_end_early` for bridge `end_early` when `end_early` is
  omitted, alongside per-camera overrides (`use_rtsp`, `backfill_enabled`, `trigger_events`, `low_battery_threshold`,
  `critical_battery_threshold`, `low_battery_hold_secs`, `low_battery_wake_on_view`, `frigate_event_secs`, `power_mode`,
  `track_stuck_spotlight`, `streaming_quality`). Removed legacy keys (`sync_power`, `power_working_mode`,
  `enforce_streaming_quality`) are rejected as unknown by `validateConfig()`. Defensive non-contradiction rules run
  across all modes:
  1. `IDLE_FPS <= LIVE_FPS`: If `idle_fps > live_fps`, logs a warning and clamps `IDLE_FPS = LIVE_FPS`.
  2. `backfill_only` & `backfill_enabled`: If `backfill_enabled: false` is set when `alwaysBackfill` is active
     (`"backfill"` or `"custom"` + `backfill_only: true`), logs a warning and keeps `backfillDownloads = true`.
     (`use_rtsp: true` and `backfill_only: true` coexist cleanly so `RTSP`-capable cameras can stream on-demand Live
     View over `RTSP` while backfilling `.zxvideo` clips on motion events.)
  3. `stream_max_secs >= hold_secs`, `view_max_secs >= view_linger_secs`, `low_battery_hold_secs <= hold_secs`, &
     `0 < critical_battery_threshold < low_battery_threshold <= 99`: Clamps `maxMs >= holdMs`, `viewMaxMs >= lingerMs`,
     `lowBatHoldMs <= holdMs`, `lowBatThreshold` to `2..99` (default `30`), and `criticalBatThreshold` to
     `1..min(98, lowBatThreshold - 1)` (default `5`) with startup warnings.
  4. `recording_clip_length >= hold_secs` when `mode: "custom"`, `power_mode: "custom"`, and
     `!recordingEndClipMotionStops`: Raises explicit `recordingClipLength` to `hold_secs` (`5..120s`) so the Eufy camera
     hardware does not cut off the stream before `hold_secs` expires.
  5. Native grouped presets (`power_mode: "battery"` -> `powerWorkingMode: 0`, `power_mode: "surveillance"` ->
     `powerWorkingMode: 1`) are never silently promoted to `2` (`Customize Recording`), even when `hold_secs` or
     `end_early` is customized on the bridge.
  6. Ignored-option warnings & `null`-filtered `/api/config`: Logs `[WARN ]` and sets inapplicable fields to `null` in
     `GET /api/config` whenever explicit options are ignored (`warnIgnoredCameraModeOptions`,
     `warnIgnoredCameraCardOptions`, `warnIgnoredTopLevelOptions`), including Eufy/session/telemetry/backfill/power/
     quality/`ptz` options on direct `rtsp_url` cameras, `backfill_only`/`power_mode: "custom"`/integer
     `streaming_quality` outside `"custom"`, `recording_*` when `power_mode !== "custom"`, `use_rtsp` on
     `"rtsp"`/`"p2p"`, `idle_timeout_secs` in backfill-only mode, card/telemetry fields under `card_theme: "none"` /
     `"minimal"`, `card_position: "center"`, or `telemetry.enabled: false`, `startup_snapshot` on `"slate"`/`"black"`,
     unused `BRIDGE_HWACCEL_DEVICE`, unused `BRIDGE_MASK_DETECTOR_*` / `fallback_detector` when no enabled `http`
     detector is active, and `BRIDGE_MASK_DETECTOR_{MODEL,TOKEN,TIMEOUT_MS}` without `BRIDGE_MASK_DETECTOR_URL`.

## Non-Invasive `power_mode`, `streaming_quality` & Telemetry Auto-Mirroring

- `power_mode` (global and per-camera: `"keep"` default, `"battery"`, `"surveillance"`, or `"custom"` in
  `mode: "custom"`):
  - `"keep"` (default): Sends **zero** Power Manager writes (`eufy-ws` only; `eufy-sdk` warns once on non-`"keep"`) so
    Eufy app schedules and battery modes stay untouched. When `hold_secs` / `end_early` (or `frigate_event_secs`) are
    omitted, `Camera` mirrors telemetry (`powerWorkingMode === 0 -> 20s, end_early: true`;
    `1 -> 60s, end_early: true`; `2 -> recordingClipLength` clamped `5..120s` and `recordingEndClipMotionStops`, falling
    back to `30s` live / `20s` backfill and `end_early: true` before telemetry arrives or on schedule/geofence modes
    `>= 3`). Explicit `hold_secs` or `end_early` in `config.yaml` always wins.
  - `"battery"` (`powerWorkingMode: 0`, default `hold_secs: 20`, `end_early: true`) and `"surveillance"`
    (`powerWorkingMode: 1`, default `hold_secs: 60`, `end_early: true`): Sync only `powerWorkingMode` without touching
    custom clip properties.
  - `"custom"` (only in `mode: "custom"`): Syncs `powerWorkingMode: 2` (`Customize Recording`), `recordingClipLength`
    (defaulting to clamped `hold_secs`), `recordingEndClipMotionStops` (defaulting to `end_early`), and
    `recordingRetriggerInterval` (default `5`).
- `streaming_quality` (global and per-camera: `"keep"` default, `"auto"`, `"low"`, `"medium"`, `"high"`, `"ultra"`, or
  integer `0..10` in `mode: "custom"`): `"keep"` sends **zero** `videoStreamingQuality` writes. Opted-in named tiers
  query `device.get_properties_metadata` once per camera (`videoStreamingQuality.states`) to map both Eufy hardware
  scales (`0..3` on doorbells/2K cameras vs `0/5/7/10` on 4K S3 cameras, with `"ultra"`/`"high"` falling back to the
  highest available state when no exact label exists).
- `hold_secs` (default `30` in live modes, `20` when `alwaysBackfill` or `power_mode: "battery"` is active, `60` under
  `power_mode: "surveillance"`) and `end_early` (default `true` across all modes): Govern live hold windows (`holdMs`),
  Frigate event durations (`eventSecs`, unless `frigate_event_secs` is set), and clean post-motion termination while
  allowing active Eufy triggers, Frigate object detections, and connected waking viewers to re-wake `RTSP` across clip
  boundaries (`AT-11`, `AT-12`).
- `track_stuck_spotlight` (experimental, default `false` globally and per-camera): Controls whether the `500ms`
  housekeeping watchdog and idle `wifiRssi` recovery turn off a camera spotlight (`light: false`) left on past `130s`
  while `IDLE` with no active triggers or pending `BackfillJob`. Disabled by default because Eufy telemetry does not
  distinguish manual or scheduled spotlight toggles.
- `trigger_events` (global and per-camera): Filters incoming Eufy trigger events locally without writing any camera
  `motionDetection*` properties; `Telemetry` inspects reported Eufy Motion Detection toggles read-only and logs a
  deduplicated `WARN` when `motionDetection` is `false` or active `trigger_events` categories are disabled in the Eufy
  app (`AT-10`).

## Session Timers, Low-Battery Saver, Frame Rates & Snapshot Options

- **Session & Viewer Timers (`stream_max_secs`, `idle_timeout_secs`, `view_linger_secs`, `view_max_secs`,
  `view_cooldown_secs`):** Active motion holds extend up to `stream_max_secs` (`900s` default, `>= hold_secs`). When
  `idle_timeout_secs > 0` (`earlySleepMs`), live motion streams poll Frigate and close early once `0` tracked objects
  remain for `idle_timeout_secs` (or `5s` after Eufy reports activity cleared once `idle_timeout_secs` of video has
  elapsed). Manual Live View sessions stay warm for `view_linger_secs` (`20s`) after the last viewer disconnects, cap
  at `view_max_secs` (`300s`, `>= view_linger_secs`), and apply a `view_cooldown_secs` (`5s`) guard against pure viewer
  re-wakes (bypassed whenever an unexpired Eufy hardware trigger is active).
- **Low-Battery Saver (`low_battery_threshold`, `critical_battery_threshold`, `low_battery_hold_secs`,
  `low_battery_wake_on_view`):** Unplugged cameras at or below `low_battery_threshold` (`30%` default) render a yellow
  battery indicator (purple at or below `critical_battery_threshold`, `5%` default), shorten live event holds to
  `low_battery_hold_secs` (`20s` default, `<= hold_secs`), and block manual Live View wakes unless
  `low_battery_wake_on_view: true` is set.
- **Frame Rates, Snapshots & Offline Grace (`live_fps`, `idle_fps`, `startup_snapshot`, `instant_event_snapshot`,
  `snapshot_capture_delay_secs`, `telemetry_poll_secs`, `offline_grace_secs`):** Encoders send `idle_fps` (`5` default,
  matching Frigate's `detect.fps` so still frames consume `~20-40 kbps` and zero detector checks when
  `record.continuous.days: 0`) while asleep, switching to `live_fps` (`15` default) during live or backfill playback.
  `startup_snapshot` (`true`, `false`, or `"always"`) wakes a camera on startup only when `sleep_screen: "snapshot"` has
  no cached file in `BRIDGE_CACHE_DIR` (`"always"` refreshes on every restart). `instant_event_snapshot: true` files
  Frigate events after `1s` of live video (`0.8s` on backfill) and falls back to a clean un-overlayed snapshot if a wake
  times out without video; when `false`, `snapshot_capture_delay_secs` (`3s` default) sets the wait window.
  `telemetry_poll_secs` (`300s` default, `0` disables) refreshes sleeping telemetry periodically. `offline_grace_secs`
  (`300s` default globally and per-camera, `0` disables) pauses a camera's persistent `RTSP` encoder so Frigate marks it
  offline after sustained direct `rtsp_url` unreachability/flapping or `HomeBase` station disconnects (keeping encoders
  running during `eufy-security-ws` or `ha-eufy-sdk-bridge` outages).

## Adapter-Specific Configuration

- **Shared settings:** `BRIDGE_*` (except `BRIDGE_EUFY_ADAPTER`), `FRIGATE_*`, `GO2RTC_*`, `HA_WEBHOOK_URL`, and shared
  camera YAML keys apply across backends; leave `BRIDGE_EUFY_ADAPTER` unset (`null`) on direct `rtsp_url`-only setups.
  Inactive adapter env vars emit `[WARN ]`.
- **`eufy-ws`:** `BRIDGE_EUFY_ADAPTER=eufy-ws`, `EUFY_WS_{HOST,PORT,URL}` ([adapter-eufy-ws.md](adapter-eufy-ws.md)).
  Supports `power_mode`, `streaming_quality`, `recording_*`, face recognition, station recycle, and Schema 21 PTZ
  (`calibrate` included); uses `10s` `DOWNLOAD_NO_VIDEO_TIMEOUT_MS`. Set `use_rtsp: false` on `P2P`-only `T8214`
  doorbells and `station_serial` on multi-station setups.
- **`eufy-sdk` (experimental; requires local upstream patches):** `BRIDGE_EUFY_ADAPTER=eufy-sdk`,
  `EUFY_SDK_{HOST,PORT,URL}` ([adapter-eufy-sdk.md](adapter-eufy-sdk.md)). Set `GO2RTC_ENABLE=0`, `RTSP_IDLE_OFF_MS=0`,
  `STREAM_IDLE_MS=0`, and `STREAM_INSTANT_START=0` on `ha-eufy-sdk-bridge`. Non-`"keep"` `power_mode` /
  `streaming_quality` warn once and are skipped; `supportsRtsp: true` uses `device.rtspUrl` (`15s` lookup;
  `evaluateDiscoveredRtspConfig()` / `shouldEnableRtspProperty()` fall back to `p2p` if `supportsRtsp: false`);
  timeouts are `5s` metadata, `20s` live (`RT-89`), `30s` recording headers, and `45s` backfill no-video.

## Dynamic Privacy Masks & Tracking (`mask_tracking`, `privacy_masks`)

- **Top-level and per-camera `mask_tracking`:** Top-level `mask_tracking` sets shared tracking defaults merged into each
  camera's `mask_tracking` override (`probe_interval_secs: 5` accepting `0` for event-driven scene-change-only probing
  or `1..3600` for periodic steady-state polling, `settle_secs: 2` clamped `0.5..60`, `miss_threshold: 3` clamped
  `1..20`, `worker_idle_unload_secs: 300` clamped `0..86400`, `debug_overlay: "off"` in `"off" | "outline" | "grid" |
"full"`, `debug_color: "yellow"` in `"yellow" | "magenta" | "cyan"`, `ir_mode: "boost"` in `"off" | "boost" |
"scene_shift" | "hold"`, `ir_confidence_boost: 0.15` clamped `0..0.5`, optional `detector` in `"static" |
"scene_shift" | "onnx" | "hybrid"` plus experimental Layer 2 `"http"`, and experimental `fallback_detector: "none"` in
  `"none" | "onnx" | "scene_shift"`). Omitting `enabled` auto-enables tracking on any camera with a non-empty
  `privacy_masks` list (set `enabled: false` to disable while keeping mask definitions).
- **Per-camera `privacy_masks[]`:** Each entry requires a unique safe `id` (`[A-Za-z0-9_-]+`) and non-empty `target`
  (semantic label/prompt such as `"tv"` or anchored `"region"`), infers `detector` from `mask.detector ->
camera.mask_tracking.detector -> root.mask_tracking.detector -> target` (`"static"` for `"region"`, `"onnx"`
  otherwise), and defaults `search_scope: "full_frame"`, `min_confidence: 0.4` (`0.05..1`), `max_instances: 1`
  (`0..20`), `cover: "frost"` (`"none" | "black" | "frost" | "pixelate"`), `frigate_mask: "none"`
  (`"none" | "motion" | "objects" | "both"`), `padding: 0.04` (`0..0.5`), `frigate_bottom_pad: 0` (`0..0.5`),
  `max_aspect_ratio_drift: 1.8` (`0..10`, `0` disables), and `max_area_ratio_drift: 2.8` (`0..20`, `0` disables).
  `validateConfig()` rejects `target: "region"` combined with `detector: "onnx"`, `"hybrid"`, or `"http"`, and requires
  normalized `approx_box: [x, y, w, h]` or `polygon` (`>= 3` normalized `[x, y]` pairs with non-zero area inside
  `[0, 1]`) whenever `target: "region"`, `detector` is `"static"` or `"scene_shift"`, or `search_scope: "hint_region"`.
- **Model override, experimental Layer 2 HTTP env vars & `/api/config`:** `BRIDGE_MASK_MODEL_PATH` overrides the Layer 1
  ONNX model path (no control characters). Opt-in `detector: "http"` uses `BRIDGE_MASK_DETECTOR_URL`
  (`http://`/`https://`), optional `BRIDGE_MASK_DETECTOR_MODEL` (direct OpenAI-compatible VLM mode), optional
  `BRIDGE_MASK_DETECTOR_TOKEN` (no whitespace/control chars), and `BRIDGE_MASK_DETECTOR_TIMEOUT_MS` (`100..60000`,
  default `5000`); these keys are rejected in `config.yaml`, and unused values emit secret-free warnings.
  `GET /api/config` exposes `mask_tracking`, `mask_model_path`, masked `mask_detector_url`, `mask_detector_model`,
  `mask_detector_token_configured`, `mask_detector_timeout_ms`, and per-camera `mask_tracking` (`null` when empty) and
  `privacy_masks` (`[]` when unset).

## Pan-and-Tilt Control (`ptz`)

- **Top-level and per-camera `ptz` (`src/infra/config/ptz-config.js`):** Optional mapping inherited by Eufy cameras
  from top-level `ptz` defaults (`enabled: "auto"` in `"auto" | true | false`, `step_ms: 700` integer `250..5000`,
  `max_steps: 15` integer `1..60`, `presets: 4` integer `1..8`, `home_preset: null` integer `1..8` or `null`, and
  `expose_calibrate: false` boolean). `"auto"` enables ONVIF Profile S (`/onvif/*`) and `POST /api/ptz/:camera` only
  when the active Eufy backend reports PTZ support without serial-prefix heuristics; `true` forces PTZ and `false`
  disables it. Hybrid `rtsp_url` + `serial` cameras with `ptz.enabled: true` dispatch PTZ without waking video or
  writing `rtspStream`. Setting `ptz` on serial-less `rtsp_url` cameras warns and resolves `ptz: null` in `/api/config`.
