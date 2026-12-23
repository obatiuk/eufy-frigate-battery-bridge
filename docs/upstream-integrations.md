# Upstream integrations: `EufyPlatform`, Frigate, `go2rtc`, and Home Assistant

Read when: changing `src/adapters/eufy/contract.js`, `src/adapters/frigate/*`, `src/adapters/go2rtc/viewers.js`,
`src/adapters/notifier/*`, `src/domain/{frigate-states,link-outage}.js`, `src/infra/service-versions.js`, or
`src/infra/upstream-health.js`.
External integrations sit behind explicit contracts (`EufyPlatform`, `Notifier`, `StatusSources` injected via
`setStatusSources` in `src/api/http-server.js` with `DISCONNECTED_STATUS_SOURCES` early-boot fallback so `src/api/*`
never imports `src/adapters/*`, and optional `MaskLocator` under `src/detection/locators/`) wired statically in
`src/app/wiring.js`.
Adapter internals live in separate docs: [adapter-eufy-ws.md](adapter-eufy-ws.md) and
[adapter-eufy-sdk.md](adapter-eufy-sdk.md).
Related: [stream-lifecycle.md](stream-lifecycle.md), [status-card-and-hud.md](status-card-and-hud.md),
[ACCEPTANCE.md](ACCEPTANCE.md) (`AT-03`, `AT-04`, `AT-07`, `AT-08`, `AT-09`, `AT-10`, `AT-14`, `AT-16`, `AT-17`,
`AT-18`).

## Eufy Adapter Contract & Selection

| Adapter    | Companion Daemon             | Status                     | Floor                             | Details                                    |
| :--------- | :--------------------------- | :------------------------- | :-------------------------------- | :----------------------------------------- |
| `eufy-ws`  | `eufy-security-ws`           | Stable                     | `>= 1.9.9` / API schema `>= 18`   | [adapter-eufy-ws.md](adapter-eufy-ws.md)   |
| `eufy-sdk` | `ha-eufy-sdk-bridge`         | Experimental (local patch) | `>= 0.8.0` / `schemaVersion >= 1` | [adapter-eufy-sdk.md](adapter-eufy-sdk.md) |
| none       | direct `rtsp_url` only (`-`) | Stable                     | -                                 | `BRIDGE_EUFY_ADAPTER` stays `null`         |

- `src/adapters/eufy/contract.js` defines `EufyPlatform`, gating `PTZ_CONTROL_METHODS` (`ptzMove`, `ptzGotoPreset`,
  `ptzSavePreset`, `ptzDeletePreset`, `ptzCalibrate`) behind `capabilities.supportsPtzControl`.
- Each adapter slice is contained by `scripts/check-layers.js` so `eufy-ws/*` and `eufy-sdk/*` never cross-import or
  leak outside `src/adapters/eufy/` and `src/app/`.

## Startup API Version Soft Validation (`src/infra/service-versions.js`)

- **Minimum Supported Versions & Protocol Floors (`MIN_SUPPORTED_VERSIONS`):**
  - `Frigate >= 0.14.0` (`GET /api/version` plain text or JSON): required for `GET /api/review` detection-to-review ID
    lookups (introduced in `0.14.0`) and `PUT /api/config/set` mask updates.
  - `go2rtc >= 1.9.0` (`GET /api` -> `version`): required for the `GET /api/streams` `core.Connection` consumer schema
    providing numeric `consumer.id` and `format_name` (`<= 1.8.5` omitted `id`).
  - `eufy-security-ws >= 1.9.9` and `maxSchemaVersion >= 18`: checked when `BRIDGE_EUFY_ADAPTER=eufy-ws` (or omitted
    without `EUFY_SDK_*`); see
    [adapter-eufy-ws.md](adapter-eufy-ws.md).
  - `ha-eufy-sdk-bridge >= 0.8.0` and `schemaVersion >= 1`: checked via `GET /healthz` when
    `BRIDGE_EUFY_ADAPTER=eufy-sdk`; see [adapter-eufy-sdk.md](adapter-eufy-sdk.md).
  - `HA_WEBHOOK_URL` is a fire-and-forget trigger webhook with no unauthenticated version endpoint.
- **Non-Disruptive Startup Guarantees (`verifyUpstreamServiceVersions`, `validateEufyWsVersion`):**
  - Runs asynchronously in `startServices()` after `startHttpServer()` and `markBridgeReady()`, so `/healthz` and
    `BRIDGE_HTTP_PORT=0` `HEALTHCHECK` probes never wait on upstream responses (`AT-08`).
  - Reads at most `64 KB` (`MAX_VERSION_RESPONSE_BYTES`, cancelling streaming bodies immediately), retries transient
    network/`5xx` failures up to `6` times (`10s` `.unref()` timer) for only the unverified service, aborts in-flight
    `fetch` calls immediately on `stopUpstreamVersionChecks()` (`SIGTERM`), ignores non-semver builds (`"dev"`), and
    logs one `[WARN ]` per outdated service (`EpisodeLogGate` signature deduplication across reconnect handshakes).

## `Frigate` HTTP Integration (`src/adapters/frigate/client.js`, `src/adapters/frigate/masks.js`)

- **External Events, Clean Snapshot Fallback & Review Lookup (`frigateEvent`):**
  - Coalesces companion triggers over `600ms` (`EVENT_DISPATCH_DELAY_MS`, upgrading `"motion"` -> `"person"` / `"car"` /
    `"dog"` and attaching `HomeBase 3` recognized face names via `tryUpgradeOrQueueFrigateEvent`).
  - Waits for sustained decoded video (`1s` `FAST_LIVE_SNAP_DELAY_MS` when `instant_event_snapshot: true`, `0.8s`
    `BACKFILL_SNAP_DELAY_MS` on backfill playback, or `snapshot_capture_delay_secs`). If a session aborts without video,
    the pending snapshot wait cancels cleanly (`isFrigateSnapshotWaitActive`); if a wake times out without video while
    still filing, `enableCleanSnapshotCardSuppression()` suppresses the status card for `450ms` so Frigate captures an
    un-overlayed cached snapshot (`AT-17`).
  - Posts `POST /api/events/<cam>/<label>/create` (`source_type: "api"`, `duration`, `include_recording: true`, and
    optional `sub_label` face name, rolling back event cooldown to `IDLE` if the `POST` fails and releasing clean
    snapshot card suppression immediately after the `POST`), then waits `1.5s` (`REVIEW_LOOKUP_DELAY_MS`) and queries
    `GET /api/review?cameras=<cam>&limit=5` to match `data.detections` and forward `review_id` to Home Assistant.
- **Active Object Hold Polling (`isFrigateCameraIdle`, `FRIGATE_CAMERA_STATES` in `src/domain/frigate-states.js`):**
  Queries `GET /api/events?cameras=<cam>&limit=10` (`2.5s` `FRIGATE_FAST_QUERY_TIMEOUT_MS`) and returns `'idle'`,
  `'active'`, or `'unknown'` (on timeout, non-`2xx`, or malformed JSON; re-exported by `src/adapters/frigate`) so
  outages neither extend holds to `stream_max_secs` nor confirm early battery-saver sleep (`AT-11`, `AT-12`).
- **Named Auto-Mask Sync (`syncFrigateMotionMasks`):**
  - Runs immediately on startup (`syncStartupFrigateMasks` before connecting the active Eufy backend), on initial
    telemetry load, every `60s` (`MASK_SYNC_INTERVAL_MS`, independent of Eufy backend readiness), and `6s` after encoder
    drop recovery.
  - Fetches `GET /api/config` (`5s` timeout) to track `frigateConnected` service health via `UpstreamHealthTracker`
    (`AT-08`, `AT-18`) and inspect each camera's `motion.mask` and `objects.mask`.
  - Applies normalized card polygons (`6px` chroma safety margin) via JSON `PUT /api/config/set` (`8s` timeout,
    `requires_restart: 0`) using named `eufy_bridge_card` mask entries (`friendly_name: "Eufy Bridge Status Card"`),
    and warns once per episode (`EpisodeLogGate`) when a configured camera name is absent from `Frigate`'s `cameras`
    dictionary.
  - When `card_theme: "none"` or `card_position: "center"`, deletes only `eufy_bridge_card` (`maskEntry: ""`), leaving
    user-defined masks untouched (`AT-17`). When `Frigate` recovers from an outage, re-verifies masks and calls
    `seedOfflineCameraSnapshots()`.

## `go2rtc` Viewer Polling (`src/adapters/go2rtc/viewers.js`) & `HA_WEBHOOK_URL` (`src/adapters/notifier/ha-webhook.js`)

- **Bulk Stream Poll & Viewer Classification (`pollViewers`, every `750ms`):**
  - Queries `GET /api/streams` once per tick (`2.5s` timeout) for all cameras, tracking `go2rtcConnected` health and
    snapshot re-seeding via `UpstreamHealthTracker` and warning once per episode (`EpisodeLogGate`) if `go2rtc` returns
    a reachable but unusable payload.
  - Filters out internal recorder consumers matching `/FFmpeg Frigate|^go2rtc/i` (`INTERNAL_RECORDER_USER_AGENT_REGEX`)
    and tracks human `WebRTC` / `MSE` / `MP4` / `HLS` viewers by `consumer.id` (triggering an immediate `15 fps`
    keyframe burst on attach).
  - Treats simultaneous attaches across multiple cameras (`distinctNewCams.size > 1 && activeViewerCams.length > 1`) as
    a multi-camera dashboard grid and ignores them (`AT-14`, except direct `rtsp_url` cameras which always connect).
  - Single-camera viewer activity on an offline Eufy camera triggers an immediate `fetchAllCameraTelemetry(true)`
    `HomeBase` refresh (`shouldRefreshOfflineOnView`) to detect swapped/recharged batteries (`AT-07`).
  - `classifyViewerAction()` evaluates offline state, pending `BackfillJob` blocks (`AT-03`, `AT-04`), active
    same-station `P2P` motion, Low-Battery Saver (`!canWakeOnViewerInLowBattery`), and `view_cooldown_secs` (`AT-09`)
    before waking or preempting (`newestViewerCam` wins when switching `P2P` cameras on the same station).
- **Two-Stage Home Assistant Webhook (`notifyHA`):** When `HA_WEBHOOK_URL` is configured, sends a `5s`-bounded JSON
  `POST` immediately on trigger (`camera`, `title`, `label`, `person`) and a second `POST` after Frigate event creation
  adding `event_id`, `review_id`, and `no_video`, logging `[WARN ]` with a `1 KB`-bounded error snippet on failure
  without interrupting Frigate event creation (`AT-17`).

## Single-Port `ONVIF` Profile S (`/onvif/*`), `POST /api/ptz/:camera` & Session PTZ (Experimental)

- Adapter-specific RPC mappings live in
  [adapter-eufy-ws.md](adapter-eufy-ws.md#schema-21-ptz-rpc-mapping-eufy-wsws-ptzjs---experimental) and
  [adapter-eufy-sdk.md](adapter-eufy-sdk.md#ptz-control-sdk-ptzjs---experimental).
- **Single-Port Multi-Camera `ONVIF` Profile S Server (`src/api/routes/onvif-soap.js` on `:8080`):**
  - Zero-dependency `SOAP` 1.1/1.2 XML parser/responder compatible with Frigate (`python-onvif-zeep`). Allows
    unauthenticated `GetSystemDateAndTime` pre-auth per the `ONVIF` Core Specification, and verifies WS-Security
    `<wsse:UsernameToken>` (`#PasswordDigest` = `Base64(SHA1(Nonce || Created || BRIDGE_HTTP_TOKEN))` and constant-time
    `#PasswordText`) or `Authorization: Basic` against `BRIDGE_HTTP_TOKEN` on all other operations (`ter:NotAuthorized`
    on mismatch).
  - Resolves target cameras on shared `:8080` via (1) `/onvif/<camera>/(device_service|media_service|ptz_service)`, (2)
    `<wsse:Username>` or `Basic` username matching camera `name` or `serial`, or (3) the sole PTZ-capable camera, and
    returns camera-scoped `XAddr` URLs from `GetServices` and `GetCapabilities` so subsequent `Media` and `PTZ` requests
    carry the target camera directly in the URL path across `GetDeviceInformation`, `GetVideoSources`, `GetProfiles`,
    `GetServiceCapabilities`, `GetConfigurations`, `GetConfiguration`, `GetConfigurationOptions`, `GetNodes`, `GetNode`,
    `GetStatus`, `GetPresets`, `ContinuousMove`, `RelativeMove`, `Stop`, `GotoPreset`, `SetPreset`, `RemovePreset`,
    `GotoHomePosition`, and `SetHomePosition`.
  - Companion `POST /api/ptz/:camera` (`src/api/routes/ptz.js`, protected by `/api/*` Bearer auth) accepts actions
    `"move"`, `"stop"`, `"preset"`, `"save_preset"`, `"delete_preset"`, `"calibrate"`, and `"home"` with optional
    `direction`, `pan`, `tilt`, and `preset` fields.
- **Session PTZ Coordinator (`src/session/ptz.js`, `src/domain/ptz.js`):**
  - Rejects unsupported cameras (`PTZ_NOT_SUPPORTED`), disconnected Eufy backend (`EUFY_DISCONNECTED`), and unplugged
    cameras at or below `critical_battery_threshold` (`CRITICAL_BATTERY`).
  - **Wake-on-PTZ & Hold Extension:** Wakes sleeping, cooldown, or backfill-playing cameras live (`initiator=onvif-ptz`,
    bypassing viewer cooldown) while coalescing rapid clicks into one deferred command replayed automatically on live
    readiness, and extends active holds on every move or preset recall.
  - **ACK-Paced Hold-to-Move, Snapshot Blur Shield & Privacy-Mask Hooks:** `ContinuousMove` dispatches step 1
    immediately, alternates pan/tilt directions on diagonal vectors, paces subsequent steps after RPC completion plus
    `step_ms` up to `max_steps` via per-camera `ManagedTimer` instances on `OrchestratorContext`, and halts immediately
    (`0` post-stop steps) on `Stop`. `PtzState` shields sleeping snapshot capture across active motion plus a `1.5s`
    settle window, caches up to `16` per-preset privacy-mask box layouts for instant `GotoPreset` seeding, triggers an
    immediate dynamic privacy-mask probe + Frigate mask sync after settle, and auto-parks to `home_preset` before
    natural sleep.
