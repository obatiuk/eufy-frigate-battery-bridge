# Eufy Adapter: `ha-eufy-sdk-bridge` (`eufy-sdk`) - Experimental

> [!NOTE]
> **Experimental:** Full `eufy-sdk` functionality (`device.rtspUrl`, `PTZ_ROTATE` stall fix, and HomeBase `3` HDD
> recording retry) requires local patches in `ha-eufy-sdk-bridge` and `@mega-yfue/eufy-sdk`. Upstream PR links will be
> added once submitted.

Read when: changing `src/adapters/eufy/eufy-sdk/*` or debugging `ha-eufy-sdk-bridge`, `EUFY_SDK_*` variables,
fast-ACK `command 1700` PTZ, hybrid direct-`RTSP` guards, or pending live `0.8.0` verification items.
Related: [upstream-integrations.md](upstream-integrations.md), [adapter-eufy-ws.md](adapter-eufy-ws.md),
[config-modes.md](config-modes.md), [stream-lifecycle.md](stream-lifecycle.md),
[docker-compose.example.eufy-sdk.yml](../deploy/docker-compose.example.eufy-sdk.yml).

## Startup Selection & Mandatory Companion Flags

- Activated with `BRIDGE_EUFY_ADAPTER=eufy-sdk` and `EUFY_SDK_HOST` / `EUFY_SDK_PORT=3000` / `EUFY_SDK_URL` (defaults to
  `ws://<host>:<port>/ws`).
- Soft-validated via `GET /healthz`: requires `ha-eufy-sdk-bridge >= 0.8.0` and `schemaVersion >= 1` using bounded
  retries (`6` attempts, `10s` `.unref()` timer) and deduplicated `[WARN ]` logs (`EpisodeLogGate`).
- **Required flags on `ha-eufy-sdk-bridge` before first boot:**
  - `GO2RTC_ENABLE=0`: Frigate owns `go2rtc`; prevents duplicate stream management.
  - `RTSP_IDLE_OFF_MS=0`: prevents companion idle sweeps from disabling `rtspStream`.
  - `STREAM_IDLE_MS=0`: lets this bridge own live stream lifecycle and teardown timing.
  - `STREAM_INSTANT_START=0`: disables the placeholder wake frame so this bridge displays its own status card until
    live video arrives.
- Eufy account login and 2FA stay inside `ha-eufy-sdk-bridge`; this bridge never stores Eufy credentials.

## Adapter-Specific Settings & Timeouts

- **Required bridge env vars:** `BRIDGE_EUFY_ADAPTER=eufy-sdk` (startup fails if any `EUFY_SDK_*` var is set without
  it on a Eufy setup), `EUFY_SDK_HOST` (default `ha-eufy-sdk-bridge`),
  `EUFY_SDK_PORT` (default `3000`, `/ws` appended), or full `EUFY_SDK_URL` (trailing slashes stripped; `/ws` is not
  appended automatically). Inactive `EUFY_WS_*` vars log `[WARN ]`.
- **Ignored `eufy-ws`-only YAML behavior:** `power_mode` and `streaming_quality` values other than `"keep"` log one
  `[WARN ]` and are skipped; `recording_*` keys only take effect under `eufy-ws` with `power_mode: "custom"`;
  `supportsFaceRecognition` and `supportsStationRecycle` are `false` (`ha-eufy-sdk-bridge` owns station recovery
  internally); `ptzCalibrate()` returns `NOT_SUPPORTED`.
- **Timeout constants:** `SDK_HTTP_TIMEOUT_MS = 5000` (metadata HTTP calls), `SDK_RECORDINGS_TIMEOUT_MS = 30000`
  (`/recordings/<sn>` database queries, `RT-95`), `SDK_RTSP_URL_RPC_TIMEOUT_MS = 15000` (`device.rtspUrl` lookup),
  `SDK_LIVE_CONNECT_TIMEOUT_MS = 20000` (`/stream` and `/audio` headers, `RT-89`),
  `SDK_RECORDING_CONNECT_TIMEOUT_MS = 30000` (buffered MP4 headers), `SDK_DOWNLOAD_NO_VIDEO_TIMEOUT_MS = 45000` (vs
  `10000` on `eufy-ws`), `SDK_PTZ_STEP_ACK_WAIT_MS = 250`, and `SDK_PTZ_STEP_RPC_TIMEOUT_MS = 35000`.

## Wire Protocol & Transport (`sdk-protocol.js`, `sdk-transport.js`)

- `sdk-protocol.js` contains pure framing helpers, command/error normalization, detection event mapping, recordings
  parsing (clip start timestamps in epoch milliseconds), and benign `command 1700` PTZ timeout classification.
- `sdk-transport.js` manages `EufySdkSession` over `WS /ws` using `{id, cmd, ...}` commands with `hello` handshake,
  keepalive ping, per-call RPC timeout correlation, send-error cleanup, stale-socket isolation, and bounded jittered
  reconnect backoff.
- `deriveSdkHttpBaseUrl()` converts the configured `ws://` / `wss://` endpoint into the companion `HTTP` / `HTTPS`
  origin for `/healthz`, `/recordings/<sn>`, and media streams, enforcing origin and path checks on every request.
- Reports upstream connectivity through `UpstreamHealthTracker` while keeping `/healthz` `200 OK` during backend
  outages (`AT-08`).

## Media Streams & `HomeBase 3` Backfill (`sdk-media.js`, `sdk-mp4-demux.js`, `index.js`)

- `sdk-media.js` provides bounded `HTTP` byte-stream helpers for `/stream/<sn>`, `/audio/<sn>`, and
  `/recording/<sn>/<name>?cipher=<id>` with cancellation cleanup, Annex-B codec sniffing, `20s` live video/audio header
  timeout (`SDK_LIVE_CONNECT_TIMEOUT_MS`, `RT-89`, covering sleeping-camera wakes under `STREAM_INSTANT_START=0` while
  keeping `SDK_HTTP_TIMEOUT_MS` at `5s` for metadata calls), `30s` recording header timeout
  (`SDK_RECORDING_CONNECT_TIMEOUT_MS`), and JSON `reason` extraction (`HTTP 404 (reason=no-data)`).
- `supportsRtsp` is enabled (`true`) against the local patched `ha-eufy-sdk-bridge` build exposing `device.rtspUrl`
  (backed by `EufyMega.reportedRtspUrl(sn)` with a `15s` client timeout covering the SDK's `12s` wait; unpatched
  upstream `0.8.0` returns `unknown cmd: device.rtspUrl`). When an adapter reports `supportsRtsp: false`,
  `evaluateDiscoveredRtspConfig()` and `shouldEnableRtspProperty()` block RTSP discovery/enabling so `mode: "auto"`
  falls back cleanly to `p2p`. Temporary local `@mega-yfue/eufy-sdk 0.6.0` patches inside
  `ha-eufy-sdk-bridge/scripts/patch-eufy-sdk.mjs` also mark `PTZ_ROTATE` unanswered (preventing `30s` `command 1700`
  head-of-line stalls) and retry `/zx/hdd_data0/` on HomeBase `3` recording `no-data` for `/zx/emmcdata/`.
- `EufySdkPlatform.startLiveStream()` calls `markP2pStreamReady(Date.now())` before `stream.start` settles, then opens
  `GET /stream/<sn>` (rolling back with `stream.stop` on HTTP failure) and optional `GET /audio/<sn>` (audio `404`
  keeps video running), cancelling both streams on `stopLiveStream()`, disconnect, or `stop()`.
- `HomeBase 3` backfill queries `GET /recordings/<sn>` (defaulting to `SDK_RECORDINGS_TIMEOUT_MS = 30000` so `~15s`
  `readDatabase` timeouts do not abort early and logging `[WARN]` on failure, `RT-95`) and downloads MP4 clips via
  `GET /recording/<sn>/<name>?cipher=<id>` (`cipherId` forwarded cleanly when present). Because `0.8.0` buffers and
  muxes the full MP4 before sending HTTP `200` headers, `sdk-media.js` defaults recording connect timeout to `30s` and
  `src/session/housekeeping.js` uses `SDK_DOWNLOAD_NO_VIDEO_TIMEOUT_MS` (`45s` on `eufy-sdk` vs `10s` on `eufy-ws`).
  `sdk-mp4-demux.js` spools each MP4 to a bounded temp file (`128 MiB` cap with backpressure and idempotent cleanup),
  probes streams via `ffprobe`, and demuxes once via `ffmpeg` into framed Annex-B H.264/H.265 access units (`RT-94`)
  and optional ADTS AAC audio (transcoding non-AAC audio when needed) before invoking `download finished`.
- `src/app/wiring.js` forwards all live and download media callbacks (`livestream video data`, `livestream audio data`,
  `livestream stopped`, `download started`, `download video data`, `download audio data`, `download finished`,
  `onDownloadFailedStop`), `onRegisterStation`, and debug-logged `onPtzNotify` into `SessionManager`.
- Deduplicates repeated automatic `rtspStream` enable writes per camera serial while keeping hybrid guards intact,
  and cycles `rtspStream` (`false -> true`, always re-enabling in `finally`) plus refreshes `device.rtspUrl` on attempt
  0 of each HomeBase RTSP wake wave (`RT-96`, skipping redundant retry-1 cycling when attempt 0 succeeded) and on
  `error/rtsp-wake-timeout` (`RT-93`).
- `src/app/bootstrap.js` schedules periodic `refreshAllTelemetry(false)` polling via `startSdkTelemetryPoller()` in
  `src/app/shutdown.js` when `telemetry_poll_secs > 0`, cleared automatically on graceful shutdown.

## Telemetry, Hybrid Direct-`RTSP` Safety & Station Recovery (`sdk-telemetry.js`, `index.js`)

- Coalesces full telemetry refreshes (`devices.list` for inventory and `device.state` `{sn}` for single-device refresh,
  unwrapping `res.response.device` when present), normalizes nested `dev.state` values, and routes ready, property,
  battery, PTZ, and detection events (matching `sn`, `serialNumber`, `deviceSn`, or `device_sn`, `RT-91`) to session
  callbacks.
- **Hybrid direct-`RTSP` cameras (`rtsp_url` + explicit `serial` + `ptz.enabled: true`):** strictly blocks `rtspStream`
  writes and skips disabling `RTSP` on stop so pan-and-tilt control never interrupts direct video feeds.
- Station recovery hooks (`adaptSdkSessionPlatform` in `src/app/`) are safe no-ops because `ha-eufy-sdk-bridge` owns
  its underlying station connections internally.

## PTZ Control (`sdk-ptz.js`) - Experimental

- Discovers PTZ support, `canSavePresets`, and preset slots dynamically from companion device metadata with zero
  serial-prefix rules, skipping empty/disabled `raw.enable: 0` slots (`RT-87`).
- Uses fast-ACK step dispatch and suppresses benign `30s` `command 1700` missing-ACK timeouts on `T8352`/`T8354`
  cameras (`@mega-yfue/eufy-sdk 0.6.0`).
- Sends positional `args: [slot]` arrays for `device.action` preset commands: `preset.goto`, `preset.save` (`6097` +
  `6032`), and `preset.delete` (`6033`). `ptzCalibrate()` returns `NOT_SUPPORTED` because no `calibrate` method exists
  on `PTZ_MEMBERS`.

## Confirmed & Pending Verification (`ha-eufy-sdk-bridge 0.8.0`)

Confirmed from live probes and `0.8.0` source (`RT-87`, `RT-88`):

- `devices.list` returns `{devices}` (live values in `dev.state`, grouped `decodedState`, top-level `lastSeenMs` and
  `p2pReachable`); `device.state` `{sn}` returns `{device}`; `device.properties` `{sn}` returns schema metadata only
  (`properties[]` + `decodedProperties`).
- `device.action` takes `{sn, action, args?}` where `args` is a positional array spread into the target method.
  `PTZ_MEMBERS` exposes `preset.goto`, `preset.preview`, `preset.save` (`PTZ_PRESET_PIC: 6097` +
  `PTZ_PRESET_GOTO: 6032`), `preset.setDefault`, `preset.delete` (`6033`), `preset.list`, and `preset.image`, with no
  `calibrate` method.
- `preset.list` returns `{result: [{id: 0..9, raw: {index, enable: 0, zoom, isdefault}}]}`; `raw.enable: 0` marks an
  empty/disabled slot (skipped by `parseSdkPresetList()`).
- `preset.goto` `{slot: 999}` on `T8352` did not validate locally and timed out on `command 1700` after `30739ms`.
- `GET /recordings/<sn>` returns `{recordings: [{name, cipherId, start, end, frames, trigger}]}` with ISO 8601 UTC
  strings for `start` and `end`.
- `GET /recording/<sn>/<name>?cipher=<id>` muxes the full MP4 into a buffer before sending HTTP `200` headers;
  `HTTP 404 {"reason":"no-data"}` can indicate either a missing clip or a station timeout sending zero bytes.
- Snapshot routes in `0.8.0` (`src/http-routes.mjs`): `GET /last-screen/<sn>` (`last-live-<sn>.jpg`) is strictly
  passive (zero P2P, returns `x-saved-at` ISO timestamp, `404` until watched once); `GET /snapshot/<sn>?mode=stored`
  does not wake the camera or run `autoHealEventImage`, but returns no timestamp header and may call
  `cam.snapshotStored()`; `GET /event-image/<sn>` triggers `autoHealEventImage` P2P queries and returns no timestamp
  header (avoid for passive startup seeding).
- `EufyMega.reportedRtspUrl(sn)` exists in `@mega-yfue/eufy-sdk` (`rtspUrl`), but unpatched `ha-eufy-sdk-bridge 0.8.0`
  does not expose an RPC for it and disables native `rtspStream` for battery saving.
- `powerSourceInfo` (`6445`, `@mega-yfue/eufy-sdk/dist/index.js` lines `4928-4937` and `14041-14046`) exposes raw
  `power_source` integers with no enum mapping (separate from `1293` `powerSource` at line `5287`, where `0 = Battery`,
  `1 = External Solar Panel`). Live `T8214` battery doorbell reported `1` and plugged `T8352`/`T8354` reported `2`, so
  `powerSourceInfo.power_source` remains intentionally unmapped.
- Failed RPC `res.error` values are plain strings (`unknown cmd`, `device ... not found`, `no action`,
  `does not support`).

Still pending live verification:

- Replacing temporary local `ha-eufy-sdk-bridge` / `@mega-yfue/eufy-sdk` patches once upstream PRs merge.
- Live `preset.save`, `preset.goto`, and `preset.delete` round-trip with positional `args: [slot]` on `T8352`/`T8354`.
- `powerSourceInfo.power_source` enum mapping across battery doorbells and plugged indoor cameras.
