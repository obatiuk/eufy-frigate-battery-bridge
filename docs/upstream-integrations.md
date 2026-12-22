# Upstream integrations: `eufy-security-ws`, Frigate, `go2rtc`, and Home Assistant

Read when: changing `src/adapters/eufy/*`, `src/adapters/frigate/*`, `src/adapters/go2rtc/viewers.js`,
`src/adapters/notifier/*`, `src/domain/{frigate-states,link-outage}.js`, `src/infra/service-versions.js`, or
`src/infra/upstream-health.js`.
External integrations sit behind explicit contracts (`EufyPlatform`, `Notifier`, `StatusSources` injected via
`setStatusSources` in `src/api/http-server.js` with `DISCONNECTED_STATUS_SOURCES` early-boot fallback so `src/api/*`
never imports `src/adapters/*`, and optional `MaskLocator` under `src/detection/locators/`) wired statically in
`src/app/wiring.js`.
Related: [stream-lifecycle.md](stream-lifecycle.md), [status-card-and-hud.md](status-card-and-hud.md),
[ACCEPTANCE.md](ACCEPTANCE.md) (`AT-03`, `AT-04`, `AT-07`, `AT-08`, `AT-09`, `AT-10`, `AT-14`, `AT-16`, `AT-17`,
`AT-18`).

## Startup API Version Soft Validation (`src/infra/service-versions.js`)

- **Minimum Supported Versions & Protocol Floors (`MIN_SUPPORTED_VERSIONS`):**
  - `Frigate >= 0.14.0` (`GET /api/version` plain text or JSON): required for `GET /api/review` detection-to-review ID
    lookups (introduced in `0.14.0`) and `PUT /api/config/set` mask updates.
  - `go2rtc >= 1.9.0` (`GET /api` -> `version`): required for the `GET /api/streams` `core.Connection` consumer schema
    providing numeric `consumer.id` and `format_name` (`<= 1.8.5` omitted `id`).
  - `eufy-security-ws >= 1.9.9` and `maxSchemaVersion >= 18` (initial WebSocket `type: "version"` frame): required for
    `station.database_query_latest_info` (added in schema `18`) and `station.database_query_by_date` (`1.9.9`).
  - `HA_WEBHOOK_URL` is a fire-and-forget trigger webhook with no unauthenticated version endpoint.
- **Non-Disruptive Startup Guarantees (`verifyUpstreamServiceVersions`, `validateEufyWsVersion`):**
  - Runs asynchronously in `startServices()` after `startHttpServer()` and `markBridgeReady()`, so `/healthz` and
    `BRIDGE_HTTP_PORT=0` `HEALTHCHECK` probes never wait on upstream responses (`AT-08`).
  - Reads at most `64 KB` (`MAX_VERSION_RESPONSE_BYTES`, cancelling streaming bodies immediately), retries transient
    network/`5xx` failures up to `6` times (`10s` `.unref()` timer) for only the unverified service, aborts in-flight
    `fetch` calls immediately on `stopUpstreamVersionChecks()` (`SIGTERM`), ignores non-semver builds (`"dev"`), and
    logs one `[WARN ]` per outdated service (`EpisodeLogGate` signature deduplication across `eufy-security-ws`
    reconnect handshakes).

## `eufy-security-ws` Transport, Property Sync & Station Recovery (`src/adapters/eufy/*`)

- **WebSocket Lifecycle, Protocol Parsing & JSON-RPC (`ws-transport.js`, `ws-protocol.js`):**
  - `ws-protocol.js` owns pure inbound frame JSON decoding and narrowing (`version`, `result`, `event`, `invalid`), RPC
    error formatting, and bounded jittered exponential reconnect backoff math (`10s` initial up to `60s` max),
    re-exported by `ws-transport.js`.
  - Skips connection completely when all configured cameras specify direct `rtsp_url` (`isRtspDirect()`).
  - Connects with a `10s` `handshakeTimeout` plus a `10s` post-open `'version'` frame watchdog, and runs a `30s`
    WebSocket `ping` keepalive loop (`10s` `pong`/inbound-message timeout) that terminates half-open dead sockets.
  - On `'version'`, calls `validateEufyWsVersion(m)`, negotiates `set_api_schema` (`Math.min(m.maxSchemaVersion, 21)`,
    scheduling a reconnect without calling `start_listening` if rejected), and sends `start_listening`. Each `call()`
    assigns `messageId: "b<seq>"` with a `20s` `.unref()` timeout (`WS_RPC_TIMEOUT_MS`, catching synchronous `ws.send`
    throws and resolving `{success: false, errorCode}` without rejecting).
  - On `close`, marks `wsReady = false`, fails pending RPCs, stops active Eufy streams (`error/eufy-disconnect`),
    updates camera `wsConnected` health (`Grey` `Disconnected` card), and retries with jittered exponential backoff
    (`10s` initial up to `60s` max, routing outage/recovery state and error deduplication through
    `UpstreamHealthTracker` and `EpisodeLogGate` while `/healthz` stays `200 OK` per `AT-08`).
- **Property Unwrapping & Serialized Hardware Sync (`telemetry-sync.js`):**
  - `unwrapProperty()` normalizes both `{value}` metadata objects and raw scalars across `eufy-security-ws` schemas,
    while `DETECTION_PROPERTY_EVENT_MAP` maps boolean `'property changed'` updates (`motionDetected`, `personDetected`,
    `ringing`, etc.) to canonical trigger names.
  - `setCameraProperty()` chains `device.set_property` calls per camera serial (`propertySyncChains`) so `HomeBase`
    never drops concurrent `P2P` `CMD_SET_PAYLOAD` writes, while `runEpochGuardedSync()` guards in-flight
    `power_mode` (`powerWorkingMode` or `recording*`), `streaming_quality` (`videoStreamingQuality` resolved via
    `device.get_properties_metadata` `states`), and `rtspStream` syncs against duplicate passes and `propertySyncEpoch`
    resets (`AT-10`). Default `power_mode: "keep"` and `streaming_quality: "keep"` send zero writes; whenever
    an opted-in `power_mode` or `streaming_quality` differs from the camera's reported settings, the bridge logs `WARN`
    with the camera's existing settings and target overrides before writing. Permanent device rejections
    (`device_invalid_property`, `device_invalid_property_value`, `device_not_supported`,
    `device_property_not_supported`, `read_only_property`) log once at `WARN` and latch the per-camera check flag so
    unsupported properties never retry on subsequent polls, while transient `no_reply` / `ws_closed` failures retry.
    Enabling `rtspStream: true` when `rtspStreamUrl` is empty immediately follows up with `device.get_properties`.
  - `applyDeviceProperties()` inspects reported Eufy Motion Detection properties (`motionDetection`,
    `motionDetectionType*`, `petDetection`, `loiteringDetection`, `soundDetection`, `cryingDetection`) strictly
    read-only (never calling `device.set_property` on them), exposes them under `telemetry.motion_detection` in
    `GET /api/status`, and logs a deduplicated `WARN` when `motionDetection` is `false` or active `trigger_events`
    categories are disabled in the Eufy app (`AT-10`).
- **Telemetry Refresh & `HomeBase` Station Self-Healing (`telemetry-sync.js`, `station-recovery.js`):**
  - `fetchAllCameraTelemetry()` coalesces concurrent callers onto one active pass (queuing one forced follow-up if
    `forceRefresh=true` arrives mid-flight) and issues `driver.poll_refresh` (`2s` `POLL_REFRESH_SETTLE_MS`) when
    forced or at most once per `60` minutes (`OFFLINE_POLL_REFRESH_COOLDOWN_MS`) while any Eufy camera is offline due to
    a recoverable power/link/timeout condition (`shouldPollRefreshWhileOffline()`, skipping `state: 2/4/5` manually
    disabled or unpaired cameras) before querying `device.get_properties` per camera.
  - `ensureInitialDriverAndStationsConnected()` checks `driver.is_connected` and `station.is_connected` after
    `start_listening`, firing `driver.connect` non-blocking so `LAN` `HomeBase` `station.connect` never stalls for
    `20s` when cloud login is unreachable.
  - If `driver.poll_refresh` times out (`no_reply`), `station.is_connected` times out (`no_reply`), a `P2P` wake
    stalls to retry `>= 2` with zero device events, or an `RTSP` wake retry toggle (`rtspStream: false -> true`) still
    yields an empty `rtspStreamUrl`, `recoverUnresponsiveStation()` recycles wedged station sessions via
    `station.disconnect -> station.connect` (`60s` `STATION_RECOVERY_COOLDOWN_MS`, skipped whenever any camera on that
    station is actively decoding video), resets per-camera hardware sync flags (`resetStationSyncFlags`), and guards
    in-flight `RTSP`/`P2P` recovery steps with `SessionAttempt` (`cam.captureSessionAttempt`) tokens.
  - Non-timeout `driver.poll_refresh` errors (such as `driver_not_connected` during a `WAN` outage) keep healthy
    `connected: true` `HomeBase` `LAN` sessions intact without calling `station.disconnect`, load cached
    `device.get_properties` for non-offline cameras (preserving `wakeTimedOutOffline` per `RT-22`), mark initial
    telemetry loaded, and suppress unforced `driver.poll_refresh` polls until the cloud driver reconnects (`RT-69`).
- **`WAN` Outages & Local `HomeBase` `LAN` Resilience (`AT-05`, `AT-08`, `RT-69`):**
  - Direct `rtsp_url` cameras stream directly from local `LAN` targets, ignore `HomeBase` station disconnect events,
    and sync `Frigate` masks immediately at startup (`syncStartupFrigateMasks`) and periodically every `60s` even while
    `eufy-security-ws` is offline.
  - `src/session/event-router.js` handles `driver` `disconnect`, `connect`, `push disconnect`, and `push connect` events
    through `OrchestratorContext`'s deduplicated `EpisodeLogGate` outage gates (`src/session/context.js`, one `WARN` per
    outage episode, one `INFO` on recovery) and updates `cloudDriverOffline` so local `HomeBase` `P2P` / `RTSP` wakes
    continue cleanly during `WAN` outages, while `LinkOutageTracker` (`src/domain/link-outage.js`, composed by
    `Telemetry`) tracks sustained `HomeBase` station disconnects across `offline_grace_secs` without pausing encoders
    during `eufy-security-ws` outages.
  - Recommended `eufy-security-ws` container settings for `LAN`-first `HomeBase` resilience:
    `STATION_IP_ADDRESSES="SN0000000001:192.0.2.10"` (static `HomeBase` `LAN` `IP`), `P2P_CONNECTION_SETUP=0` (prefer
    local `LAN` `P2P`), and `NODE_OPTIONS=--dns-result-order=ipv4first`. Note that `HomeBase` firmware runs periodic
    `ICMP` canary pings to `8.8.8.8` / `1.1.1.1`; `VLAN` firewall rules that silently drop or isolate `HomeBase`
    `WAN` traffic should account for that firmware behavior when testing offline operation.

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
  - Runs immediately on startup (`syncStartupFrigateMasks` before `connectWs()`), on initial telemetry load, every
    `60s` (`MASK_SYNC_INTERVAL_MS`, independent of `eufy-security-ws` readiness), and `6s` after encoder drop recovery.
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

## Single-Port `ONVIF` Profile S (`/onvif/*`), `POST /api/ptz/:camera` & Schema 21 PTZ

- **Vendor-Neutral `EufyPlatform` PTZ Contract & Schema 21 RPCs (`contract.js`, `eufy-ws/ptz-control.js`):**
  - `EufyPlatform` gates `PTZ_CONTROL_METHODS` (`ptzMove`, `ptzGotoPreset`, `ptzSavePreset`, `ptzDeletePreset`,
    `ptzCalibrate`) behind `capabilities.supportsPtzControl`.
  - `ptz-control.js` discovers PTZ support dynamically from `eufy-security-ws` device properties, command metadata, and
    preset lists (`panAndTilt`, `panTilt`, `commands`, `presets`) with zero hardcoded serial-prefix rules, and maps
    commands to Schema 21 RPCs: `device.pan_and_tilt` (`rotate360 -> 0`, `left -> 1`, `right -> 2`, `up -> 3`,
    `down -> 4`), `device.preset_position`, `device.save_preset_position`, `device.delete_preset_position`, and
    `device.calibrate`.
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
  - Rejects unsupported cameras (`PTZ_NOT_SUPPORTED`), disconnected `eufy-security-ws` (`EUFY_DISCONNECTED`), and
    unplugged cameras at or below `critical_battery_threshold` (`CRITICAL_BATTERY`).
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
