# Eufy Adapter: `eufy-security-ws` (`eufy-ws`)

Read when: changing `src/adapters/eufy/eufy-ws/*` or debugging `eufy-security-ws` WebSocket transport, schema
negotiation, property sync, `HomeBase` station recovery, `WAN`/`LAN` resilience, or Schema 21 PTZ RPCs.
Related: [upstream-integrations.md](upstream-integrations.md), [adapter-eufy-sdk.md](adapter-eufy-sdk.md),
[config-modes.md](config-modes.md), [stream-lifecycle.md](stream-lifecycle.md), [ACCEPTANCE.md](ACCEPTANCE.md)
(`AT-05`, `AT-08`, `AT-10`).

## Startup Selection & Compatibility

- Active when `BRIDGE_EUFY_ADAPTER=eufy-ws` or omitted (when no `EUFY_SDK_*` var is set), with `EUFY_WS_HOST` /
  `EUFY_WS_PORT=3000` / `EUFY_WS_URL` (template:
  [docker-compose.example.eufy-ws.yml](../deploy/docker-compose.example.eufy-ws.yml)).
- Soft-validated on WebSocket `type: "version"`: requires `eufy-security-ws >= 1.9.9` and `maxSchemaVersion >= 18`
  (`station.database_query_latest_info` added in schema `18`, `station.database_query_by_date` in `1.9.9`).
- Tested on `eufy-security-ws 3.1.0+` / schema `21`.
- **`eufy-ws`-specific settings:** `BRIDGE_EUFY_ADAPTER=eufy-ws`, `EUFY_WS_HOST`, `EUFY_WS_PORT`, `EUFY_WS_URL`,
  non-`"keep"` `power_mode` / `streaming_quality`, `recording_*` custom clip keys, `use_rtsp: false` on `P2P`-only
  `T8214` doorbells, explicit `station_serial` on multi-station setups, and `10s` `DOWNLOAD_NO_VIDEO_TIMEOUT_MS` (vs
  `45s` on `eufy-sdk`). All helper modules use `ws-` prefixes (`ws-protocol.js`, `ws-transport.js`, `ws-telemetry.js`,
  `ws-station-recovery.js`, `ws-recording-parser.js`, `ws-ptz.js`).

## WebSocket Transport & JSON-RPC (`ws-transport.js`, `ws-protocol.js`)

- `ws-protocol.js` owns pure inbound frame JSON decoding and narrowing (`version`, `result`, `event`, `invalid`), RPC
  error formatting, and bounded jittered exponential reconnect backoff math (`10s` initial up to `60s` max), re-exported
  by `ws-transport.js`.
- Skips connection completely when all configured cameras specify direct `rtsp_url` (`isRtspDirect()`).
- Connects with a `10s` `handshakeTimeout` plus a `10s` post-open `'version'` frame watchdog, and runs a `30s`
  WebSocket `ping` keepalive loop (`10s` `pong`/inbound-message timeout) that terminates half-open dead sockets.
- On `'version'`, calls `validateEufyWsVersion(m)`, negotiates `set_api_schema` (`Math.min(m.maxSchemaVersion, 21)`,
  scheduling a reconnect without calling `start_listening` if rejected), and sends `start_listening`. Each `call()`
  assigns `messageId: "b<seq>"` with a `20s` `.unref()` timeout (`WS_RPC_TIMEOUT_MS`, catching synchronous `ws.send`
  throws and resolving `{success: false, errorCode}` without rejecting).
- On `close`, marks `wsReady = false`, fails pending RPCs, stops active Eufy streams (`error/eufy-disconnect`), updates
  camera `wsConnected` health (`Grey` `Disconnected` card), and retries with jittered exponential backoff (`10s`
  initial up to `60s` max, routing outage/recovery state and error deduplication through `UpstreamHealthTracker` and
  `EpisodeLogGate` while `/healthz` stays `200 OK` per `AT-08`).

## Property Unwrapping & Serialized Hardware Sync (`ws-telemetry.js`)

- `unwrapProperty()` normalizes both `{value}` metadata objects and raw scalars across `eufy-security-ws` schemas,
  while `DETECTION_PROPERTY_EVENT_MAP` maps boolean `'property changed'` updates (`motionDetected`, `personDetected`,
  `ringing`, etc.) to canonical trigger names.
- `setCameraProperty()` chains `device.set_property` calls per camera serial (`propertySyncChains`) so `HomeBase` never
  drops concurrent `P2P` `CMD_SET_PAYLOAD` writes, while `runEpochGuardedSync()` guards in-flight `power_mode`
  (`powerWorkingMode` or `recording*`), `streaming_quality` (`videoStreamingQuality` resolved via
  `device.get_properties_metadata` `states`), and `rtspStream` syncs against duplicate passes and `propertySyncEpoch`
  resets (`AT-10`).
- Default `power_mode: "keep"` and `streaming_quality: "keep"` send zero writes; whenever an opted-in `power_mode` or
  `streaming_quality` differs from the camera's reported settings, the bridge logs `WARN` with existing settings and
  target overrides before writing.
- Permanent device rejections (`device_invalid_property`, `device_invalid_property_value`, `device_not_supported`,
  `device_property_not_supported`, `read_only_property`) log once at `WARN` and latch the per-camera check flag so
  unsupported properties never retry on subsequent polls, while transient `no_reply` / `ws_closed` failures retry.
- Enabling `rtspStream: true` when `rtspStreamUrl` is empty immediately follows up with `device.get_properties`.
- `applyDeviceProperties()` inspects reported Eufy Motion Detection properties (`motionDetection`,
  `motionDetectionType*`, `petDetection`, `loiteringDetection`, `soundDetection`, `cryingDetection`) strictly read-only
  (never calling `device.set_property` on them), exposes them under `telemetry.motion_detection` in `GET /api/status`,
  and logs a deduplicated `WARN` when `motionDetection` is `false` or active `trigger_events` categories are disabled in
  the Eufy app (`AT-10`).

## Telemetry Refresh & `HomeBase` Station Self-Healing (`ws-telemetry.js`, `ws-station-recovery.js`)

- `fetchAllCameraTelemetry()` coalesces concurrent callers onto one active pass (queuing one forced follow-up if
  `forceRefresh=true` arrives mid-flight) and issues `driver.poll_refresh` (`2s` `POLL_REFRESH_SETTLE_MS`) when forced
  or at most once per `60` minutes (`OFFLINE_POLL_REFRESH_COOLDOWN_MS`) while any Eufy camera is offline due to a
  recoverable power/link/timeout condition (`shouldPollRefreshWhileOffline()`, skipping `state: 2/4/5` manually disabled
  or unpaired cameras) before querying `device.get_properties` per camera.
- `ensureInitialDriverAndStationsConnected()` checks `driver.is_connected` and `station.is_connected` after
  `start_listening`, firing `driver.connect` non-blocking so `LAN` `HomeBase` `station.connect` never stalls for `20s`
  when cloud login is unreachable.
- If `driver.poll_refresh` times out (`no_reply`), `station.is_connected` times out (`no_reply`), a `P2P` wake stalls to
  retry `>= 2` with zero device events, or an `RTSP` wake retry toggle (`rtspStream: false -> true`) still yields an
  empty `rtspStreamUrl`, `recoverUnresponsiveStation()` recycles wedged station sessions via
  `station.disconnect -> station.connect` (`60s` `STATION_RECOVERY_COOLDOWN_MS`, skipped whenever any camera on that
  station is actively decoding video), resets per-camera hardware sync flags (`resetStationSyncFlags`), and guards
  in-flight `RTSP`/`P2P` recovery steps with `SessionAttempt` (`cam.captureSessionAttempt`) tokens.
- Non-timeout `driver.poll_refresh` errors (such as `driver_not_connected` during a `WAN` outage) keep healthy
  `connected: true` `HomeBase` `LAN` sessions intact without calling `station.disconnect`, load cached
  `device.get_properties` for non-offline cameras (preserving `wakeTimedOutOffline` per `RT-22`), mark initial telemetry
  loaded, and suppress unforced `driver.poll_refresh` polls until the cloud driver reconnects (`RT-69`).

## `WAN` Outages & Local `HomeBase` `LAN` Resilience (`AT-05`, `AT-08`, `RT-69`)

- Direct `rtsp_url` cameras stream directly from local `LAN` targets, ignore `HomeBase` station disconnect events, and
  sync `Frigate` masks immediately at startup (`syncStartupFrigateMasks`) and periodically every `60s` even while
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
  `ICMP` canary pings to `8.8.8.8` / `1.1.1.1`; `VLAN` firewall rules that silently drop or isolate `HomeBase` `WAN`
  traffic should account for that firmware behavior when testing offline operation.

## Schema 21 PTZ RPC Mapping (`eufy-ws/ws-ptz.js`) - Experimental

- Discovers PTZ support dynamically from `eufy-security-ws` device properties, command metadata, and preset lists
  (`panAndTilt`, `panTilt`, `commands`, `presets`) with zero hardcoded serial-prefix rules.
- Maps vendor-neutral `PTZ_CONTROL_METHODS` to Schema 21 RPCs:
  - `ptzMove` -> `device.pan_and_tilt` (`rotate360 -> 0`, `left -> 1`, `right -> 2`, `up -> 3`, `down -> 4`)
  - `ptzGotoPreset` -> `device.preset_position`
  - `ptzSavePreset` -> `device.save_preset_position`
  - `ptzDeletePreset` -> `device.delete_preset_position`
  - `ptzCalibrate` -> `device.calibrate`
