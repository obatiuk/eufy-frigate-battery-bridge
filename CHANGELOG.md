# Changelog

Finished work, newest first. Open work lives in [docs/TODO.md](docs/TODO.md).

## v0.0.8

- Cycle HomeBase RTSP streaming immediately on Eufy SDK initial wakes and mid-session re-wakes while skipping redundant
  first-retry cycles when the initial cycle succeeded
- Wait up to 30s for Eufy SDK recording list queries instead of aborting silently at 5s, and log a warning when a
  recording list query fails
- Cycle HomeBase RTSP streaming and refresh reported RTSP URLs on Eufy SDK retries and wake timeouts while keeping
  direct RTSP cameras untouched and logging adapter-accurate retry messages
- Frame Eufy SDK demuxed backfill video into complete access units so backfill packet counts and estimated clip
  durations match decoded frames
- Accept device serial variants on inbound Eufy SDK WebSocket events so doorbell backfills and camera push triggers
  route instead of being silently dropped
- Gate routine encoder stdin drain trace records behind the adaptive pre-wake ring while recording anomalous drain
  stalls directly
- Log direct RTSP stream drops with a dedicated direct-end initiator instead of the generic Eufy RTSP-end label
- Default the Eufy adapter to the WebSocket backend when omitted, reject omitted adapter selection when Eufy SDK
  settings are present, keep direct RTSP setups adapter-free, validate only the active adapter endpoint settings,
  and warn when inactive adapter variables are set
- Add an implemented features matrix to the README, label pan-and-tilt control and the Eufy SDK adapter as
  experimental with local patch notes, segregate shared and adapter-specific settings, and update stale preset notes
- Rename Eufy WebSocket adapter helper modules and unit tests to consistent WebSocket prefixes without changing
  behavior, exports, or locked acceptance tests
- Extend Eufy SDK live video and audio header wait timeouts to 20s for sleeping-camera wakes, raise Eufy SDK buffered
  backfill no-video timeouts to 45s while keeping WebSocket downloads at 10s, and gate RTSP discovery and automatic
  enabling on active adapter RTSP capability so automatic mode falls back to peer-to-peer when unsupported
- Re-enable RTSP pull capability for the Eufy SDK adapter using companion reported RTSP URL discovery with a 15s
  timeout and masked logging, and document disabling instant placeholder wake frames on `ha-eufy-sdk-bridge`
- Align Eufy SDK single-device refresh, positional pan-and-tilt preset commands, encrypted recording queries, and
  offline recovery logging with the live SDK bridge contract, and disable unsupported calibrate commands
- Fix Eufy SDK nested device telemetry parsing, ignore schema metadata and unverified power source enums, and skip
  disabled empty pan-and-tilt preset slots
- Add live HTTP video and audio streaming with codec detection, bounded temporary-file MP4 backfill demuxing, full
  callback wiring, periodic telemetry polling, and a loopback HTTP and FFmpeg integration test for the Eufy SDK adapter
- Split Eufy WebSocket and Eufy SDK adapter guides and Compose examples, clarify example config comments in plain
  English, and align repository docs with the dual-adapter layout
- Add a separate Eufy SDK platform adapter targeting standalone `ha-eufy-sdk-bridge` for discovery, live video and
  audio, telemetry, HomeBase 3 recording backfill, and pan-and-tilt control without extra dependencies or credentials
- Clean up Eufy SDK spool overflow failures automatically with HTTP chunk backpressure, stream-close rejection on
  backpressured cleanup, and a 2-minute FFmpeg demux timeout, latch permanent RTSP property rejections while retrying
  transient failures, emit adapter-accurate wake and disconnect labels, warn instead of failing on invalid adapter
  values in direct RTSP-only configs, and fix URL override documentation plus parallel test isolation
- Skip pan-and-tilt home auto-park state updates on hybrid direct RTSP cameras when no stop teardown RPC runs
- Report the active Eufy adapter in configuration and status API responses, enforce startup capability checks and
  one-time tuning warnings, and soft-validate the SDK bridge health endpoint and schema version on startup
- Emit adapter-specific wake initiators and backend labels across stream logs, record the optional Eufy adapter in
  flight-recorder segment headers, and mark SDK sessions ready for packet ingest before stream start settles

## v0.0.7

- **BREAKING:** Remove `T8214` doorbell and `T8030` `HomeBase 3` serial-prefix detection so streaming decisions rely on
  configuration and runtime capabilities; on the `eufy-security-ws` backend, set `use_rtsp: false` explicitly for
  `P2P`-only `T8214` doorbells in `mode: "backfill"`, `"auto"`, or `"custom"`, and set `station_serial` explicitly on
  multi-station setups where fallback discovery now picks the first sibling camera with any station serial
  ([UG-01](docs/upgrading.md#ug-01-remove-t8214-and-t8030-serial-prefix-detection))
- **BREAKING:** Rename API status health field `ws_connected` to `eufy_connected`, disconnect error code
  `WS_DISCONNECTED` to `EUFY_DISCONNECTED`, diagnostic HUD service prefix `WS:` to `EF:`, and backend disconnect wording
  to `Eufy backend` ([UG-02](docs/upgrading.md#ug-02-rename-websocket-specific-api-hud-and-error-names))
- Rename log-only stale livestream restart initiator `bridge/eufy-ws` to `bridge/stale-stream` and backend disconnect
  stop initiator `error/ws-disconnect` to `error/eufy-disconnect`
  ([UG-02](docs/upgrading.md#ug-02-rename-websocket-specific-api-hud-and-error-names))
- Add native pan-and-tilt camera control for Frigate and Home Assistant over a single-port multi-camera ONVIF Profile S
  service and companion REST endpoint, with automatic capability discovery, wake-on-pan for sleeping cameras,
  acknowledgment-paced hold-to-move stepping with instant stop, preset recall and saving, optional motor calibration and
  home auto-park before sleep, critical-battery protection, post-pan snapshot blur shielding, and immediate dynamic
  privacy-mask re-probing and per-preset mask caching; hybrid direct `RTSP` cameras with an explicit serial and
  `ptz.enabled: true` dispatch pan-and-tilt commands without waking video or toggling `RTSP` streams, while property
  discovery stays scoped to full Eufy cameras
- Add vendor-neutral per-camera adapter capability validation and one-time warnings when opted-in power, streaming
  quality, or experimental spotlight settings are unsupported by the camera or active Eufy backend
- Organize source code into clear top-down layers so dependencies flow in one direction, decouple HTTP status routes and
  stream sessions from external service clients, keep domain and overlay drawing free of file or network I/O, and
  enforce import, file-size, and global-state limits in automated checks
- Split large media, privacy-mask drawing, Eufy WebSocket parsing, stream session, backfill playback, debug HUD, and
  camera helper files into smaller focused modules with dedicated unit tests
- Load saved privacy masks and render initial sleeping status cards before exposing cameras on startup, avoid extra
  memory allocations in frequent stream-health checks, accept zero timestamps when parsing recordings, and reject
  inherited object property names in state transitions
- Report since-startup wake, streaming, go2rtc producer stall, and hardware-encoding fallback counters in status
  responses, and log one warning per stall and recovery without extra background polling
- Stop running FFmpeg encoder and decoder processes cleanly within fixed shutdown timeouts, and keep the 250ms settle
  pause after canceled downloads or stopped streams without delaying requests canceled before starting
- Ignore outdated WebSocket messages and housekeeping poll replies after a reconnect, prevent an exiting FFmpeg encoder
  from clearing its replacement's drain timer, and cap queued backfill clips at 64 by dropping already-matched clips
  first
- Prevent duplicate P2P stop requests during teardown, avoid taking over an external P2P stream when another camera on
  the same HomeBase is already streaming, and track reconnect timers separately per station
- Add experimental external HTTP privacy-mask detection supporting custom detection servers and OpenAI-compatible vision
  models, drift and outage fallbacks, a YOLO-World example server with safe token comparison, per-prompt confidence
  filtering, and pre-decode oversized-image rejection, and updated setup diagrams and guides
- Allow disabling periodic privacy-mask checks by setting the probe interval to zero so masks re-check only on startup,
  scene changes, or manual requests, while keeping retry backoff and existing mask positions during detector outages
- Wait for HomeBase to confirm RTSP is re-enabled before opening a stream, avoid creating duplicate Frigate events while
  Frigate is already tracking an object, automatically re-wake HomeBase RTSP streams that drop mid-hold during an
  external API wake, and fall back to configured hold durations when API wake requests omit a valid numeric duration
- Share a single module-reload helper across tests, include live upstream service status in privacy-mask probe
  responses, improve test isolation for missing ONNX models, hardware device paths, parallel traces, and shutdown
  cleanup, and expand test coverage for resolution changes, AAC audio muxing, privacy-mask routes, session wake and
  livestream routing, and graceful shutdown

## v0.0.6

- Serve the privacy mask box and polygon picker from dedicated static HTML, CSS, and JavaScript files through an
  allowlisted route map with a strict Content Security Policy prohibiting inline scripts and styles
- Self-heal persisted custom privacy mask polygons whose bounds diverge from their saved box on startup and project
  resized cold edge-shift locks cleanly instead of shifting full configured polygon dimensions by top-left offset
- Preserve locked custom privacy mask polygons across edge-shift deadband and pan fallbacks, honor valid edge-shift
  registrations below semantic ONNX confidence thresholds, anchor cold-start edge-shift probes on cache-restored locked
  boxes, keep sibling edge-shift masks anchored across hybrid daylight rebases, skip ONNX worker pre-warming during
  monochrome infrared motion when infrared mode skips ONNX, and guard ONNX worker fork errors, warm prewarm idle-unload
  timers, and per-child shutdown timers
- Prevent follow-up backfill clip queries from stealing a newer queued event's pre-roll clip while preserving multi-clip
  split continuity for clips recorded during the earlier event's activity span
- Tag privacy mask HTTP API and box-picker UI requests distinctly in flight-recorder traces and restrict overdue
  backfill flush attribution in the offline trace analyzer to backfill playback sessions
- Add dynamic privacy masks with validated global and per-camera tracking configuration, arbitrary N-point polygons and
  normalized bounding boxes, zero-ML static and Sobel edge-shift detectors, an isolated lazy-forked Layer 1 ONNX worker
  with pruned WASM SIMD runtime, SHA-256-verified NanoDet-Plus model, optional custom model path override, and idle
  memory unloading, plus a hybrid edge-shift and ONNX detector with daylight anchor rebasing, monochrome infrared
  night-vision guards, and reference aspect-ratio and area drift filtering
- Add zero-allocation in-stream black, temporally damped frosted, and pixelated privacy covers and calibration debug
  overlays painted beneath status cards on live frames and sleeping snapshot cards while keeping cached snapshots clean
  and preserving the zero-copy live fast path when inactive
- Add mask-excluded scene-change gating with hold-on-pan and dark-infrared retention, multi-instance matching with
  deadband and smoothing, fingerprint-keyed atomic mask cache persistence restored before initial sleeping cards,
  startup mask summary logs, and dynamic Frigate motion and object mask synchronization with deadband, per-camera
  cooldown, and orphan cleanup
- Add HTTP mask status, clean snapshot, immediate probe, and auto-expiring debug overlay endpoints alongside a
  read-only browser box and polygon picker supporting drag, resize, vertex editing, loading configured masks,
  sub-threshold candidate previews, Frigate sync status, and auto-probe polling
- Add end-to-end privacy mask acceptance coverage, hot-path cover and scene-change benchmarks, and the Layer 1 privacy
  masks setup and calibration guide
- **BREAKING:** Rename the status card Frigate mask option from `auto_frigate_mask` to `card_frigate_mask` in
  `config.yaml` and `/api/config` responses, rejecting the removed `auto_frigate_mask` key at startup
- Pause the persistent `RTSP` encoder after a configurable grace period (5 minutes by default) when a direct `RTSP`
  camera stays unreachable or keeps flapping without sustained video or when a `HomeBase` station remains disconnected,
  so Frigate reports the camera offline and automatically recovers the stream as soon as connectivity stabilizes while
  keeping encoders running during `eufy-security-ws` outages
- Reset the one-time `RTSP` property sync flag when a recovery reset cannot finish re-enabling `RTSP` so reconnect
  telemetry sync and the next wake proactively re-enable it
- Enforce non-alphabetical class member ordering and define-before-use lint checks across source modules and reorder
  existing source declarations to comply without adding baseline suppressions
- Reorder build, cleaning, verification, and general targets onto the standard section spine with grouped help output
- Give global telemetry polling, viewer cooldown, backfill delay, and snapshot capture delay options dedicated default
  and clamp bound constants without changing runtime values
- Pace `HomeBase` `RTSP` recovery resets with a settle pause between disabling and re-enabling `RTSP`, serialize
  concurrent wake attempts behind in-flight resets, and automatically re-enable `RTSP` and retry when starting a stream
  is rejected as disabled
- **BREAKING:** Require `Content-Type: application/json` on `/api/wake` `POST` requests with a non-empty body
  (returning `415` otherwise while keeping empty `POST` bodies without headers allowed)
- Add optional Bearer token authentication for HTTP API endpoints while keeping container liveness probes
  unauthenticated and document host loopback binding

## v0.0.5

- Improve internet outage resilience for local cameras and `HomeBase` stations by syncing `Frigate` masks immediately
  on startup and periodically even while `eufy-security-ws` is offline, connecting `LAN` `HomeBase` stations without
  waiting on hung cloud logins, preserving connected `HomeBase` `P2P` links and cached online camera properties when
  cloud polling is disconnected, suppressing noisy repeated unforced cloud polls during outages, and logging
  cloud-driver and push-channel disconnects once per outage episode
- Fix live stream pipe drain stalls and persistent multi-second buffer lag by keeping steady live frame pacing on the
  single `15 fps` deadline clock, gently thinning sustained live queue backlogs back toward low latency after Wi-Fi or
  connect bursts, awaiting flight-recorder initialization before spawning boot encoders, and calibrating offline trace
  duplicate deltas, queue-delayed static scenes, decoder exit metrics, and `FFmpeg` stderr noise filtering
- Smooth live and recorded `RTSP` streaming by snapping persistent encoder output onto a constant `15 fps` grid with
  unbatched `AAC` `RTP` packets and standard audio/video interleaving, switching `VA-API` encoders to variable-bitrate
  rate control with automatic Constant `QP` and software fallbacks, unifying video and `64ms` audio playback onto
  drift-compensated deadline clocks without `50 fps` catch-up bursts, and expanding the live burst queue to `3` seconds
- Improve video decoder color accuracy, packet resilience, and `RTSP` stream continuity by converting explicitly tagged
  `BT.601` high-definition streams to limited-range `BT.709`, discarding corrupt mid-GOP video slices instead of
  smearing frames, clamping `RTSP` output timestamps monotonically, accelerating mid-session `HomeBase` `RTSP` re-wakes
  to `3` seconds after repeated handshake failures, falling back automatically to video-only mode on audio-less `RTSP`
  streams, and queuing detached backfill packets across spawn retries
- Guard in-flight media buffers against pipe backpressure corruption by rendering updated status cards into a spare
  frame buffer, rotating multi-chunk audio pipe ticks across a `32`-slot ring buffer, and isolating cached snapshot
  frames across mid-session decoder resets
- Add an opt-in zero-allocation binary flight recorder with adaptive pre-wake ring buffering, four-segment and
  per-restart run archive rotation with configurable retention limits, `URL`, `IP`, and camera serial redaction with
  preserved string dictionaries across rotations, automatic runtime, garbage-collection, WebSocket, and HTTP probe
  correlation, five-clock media continuity tracking with `50ms` backpressure gating and per-stream `RTSP` video
  progress, a live trace summary HTTP endpoint, an offline trace inspection and multi-session replay extraction tool
  with archived run discovery and wallclock correlation, and on-demand tracer and calibrated trace-replay benchmarks
- Isolate direct `RTSP` cameras from `HomeBase` station health, disconnect, and reconnect events in mixed camera
  configurations
- Scope single-suite test and benchmark helpers into per-category helper folders while keeping cross-suite stubs shared
- Improve `HomeBase 3` backfill and live stream color accuracy, bitrate headroom, and playback smoothness by normalizing
  full-range and untagged high-definition camera feeds, status cards, diagnostic HUD overlays, and cached `JPEG`
  snapshots to limited-range `BT.709` without multi-cycle chroma drift, scaling encoder rate caps proportionally for
  higher-resolution canvases, flushing encoded `RTSP` video packets without `128ms` audio-interleave clumping, pacing
  buffered backfill frames on drift-free wallclock deadlines across pipe backpressure drains and mid-clip framerate
  shifts, and matching source clip framerates and Frigate event durations for `10 fps` night-vision and `20 - 30 fps`
  recordings
- Fix choppy live `RTSP` video freezes and timestamp jumps across Live View and recorded clips by shrinking initial
  `RTSP` decoder probe buffering, expanding and smoothly catching up Wi-Fi `TCP` burst queues without head drops across
  all configured live frame rates, resynchronizing sub-2-second backward `RTCP` timestamp shifts in the framerate
  filter, and aligning persistent `RTSP` encoder rawvideo timebases, variable-rate bitrate control, and `64ms` `AAC`
  audio ticks
- Improve testability by organizing isolated unit, integration, acceptance, regression, and on-demand performance
  benchmark suites with unified catalogs and expanded acceptance coverage
- Improve diagnostic HUD rendering performance and cut per-frame memory allocations by caching sleeping backdrops,
  pre-computing panel masks, and inlining pixel blending
- Improve code maintainability by consolidating camera domain coordination, replacing single-use builders with pure
  functions, pairing `P2P` video and audio decoder lifecycles, and retiring legacy option adapters

## v0.0.4

- Install `FFmpeg` in continuous integration jobs so real-binary media pipe tests run on hosted Linux runners before
  building and publishing container images
- Fix a ~2-second mid-clip video freeze during `HomeBase 3` `P2P` backfill playback by decoupling `P2P` `AAC` audio
  decoding into a dedicated lightweight `FFmpeg` child process, drain pre-keyframe queued `P2P` audio packets on attach,
  flush all queued and buffered backfill audio on end-of-file even when the video decoder exits first, and enforce
  real-binary pipe boundary tests and bounded refactor slices in the project change workflow
- Reset wedged `HomeBase` `RTSP` mounts and refresh stream URLs on wake retries and wake timeouts, recycle unresponsive
  station sessions when a camera stays silent behind echoed `RTSP` start acknowledgments, clear stuck waking session
  states when a mid-stream `RTSP` re-wake times out into cooldown, and restore missing spaces in `FFmpeg` `RTSP` status
  error logs while filtering secondary end-of-file filter noise
- Reduce runtime memory churn across status and configuration endpoints, partial camera sensor updates, stream viewer
  polling, inbound WebSocket events, idle background checks, and live status card and diagnostic HUD overlays, preserve
  exact stream consumer counts when multiple internal recorders are attached, and cap the default container JavaScript
  heap at 128 MB to bound heap growth on multi-GB hosts
- Parse inbound WebSocket messages, Frigate event and camera-mask responses, stream consumer tables, and YAML
  configuration mappings into validated shapes at external boundaries, and enable strict static type checking across
  source, tooling, and unit and regression test suites
- Centralize background timer handles, exponential retry backoffs, concurrent property-write guards, upstream health and
  warning deduplication, and wake cancellation tokens, and encapsulate WebSocket session and stream orchestrator state
  inside isolated context instances with single-call test resets
- Stamp immutable per-camera capability traits at startup, assemble camera settings, media arguments, wake triggers, and
  runtime configuration and status API responses through staged capability-gated builders, and drive motion channel
  checks, ignored-option warnings, viewer wake blocks, clip field lookups, and HTTP method routing from frozen rule
  tables
- Coordinate per-camera stream sessions, frame buffering, idle radio guards, Frigate activity checks, and status
  projections through encapsulated sub-models with pure read-only queries, explicit state-commit commands, and
  structured boundary options
- Pre-compute immutable status card geometry, crystal surfaces, icon slots, and theme capabilities once per camera at
  startup, assemble diagnostic HUD rows and rail indicators from encapsulated sub-model slices, and split overlay
  drawing into one layout-bound renderer per theme with byte-identical rendered frames
- Migrate cached camera snapshots across camera name additions, renames, and removals by matching the camera's hardware
  serial so low-battery cameras keep their sleeping picture without unnecessary startup wakes or orphaned cache files
- Clarify in the setup checklist and troubleshooting guide that the Home Assistant Eufy Security integration or all of
  its camera entities (along with any duplicate standalone stream server on the same ports) must be disabled so Frigate
  owns camera streaming without competing `HomeBase` sessions

## v0.0.3

- Rewrite the user setup guide with a table of contents, plain-language explanations of camera, power, and
  streaming-quality modes near the top, progressive step-by-step setup examples from default to custom, spaced reference
  tables, and synced diagnostic and `HTTP` wake documentation
- **BREAKING:** Replace automatic Eufy power-mode and streaming-quality overrides with non-invasive keep-by-default
  profiles (rejecting the removed legacy power and quality configuration keys at startup and logging a warning with the
  camera's existing settings whenever an opted-in profile overrides them), inspect Eufy app motion detection toggles
  read-only to warn when active event triggers are disabled on the camera and report them in runtime status, mirror
  reported camera recording settings when timers are omitted, shorten default live and backfill hold windows to 30 and
  20 seconds with early motion-clear termination across all modes while continuing active streams across clip
  boundaries, latch unsupported device property writes, and skip or back off background station refreshes to 60 minutes
  when cameras are manually disabled or offline
- Rename cached camera snapshot files to include the camera name and local capture timestamp, automatically migrate
  legacy snapshot files and prune superseded ones, and log restored snapshot timestamps and relative ages at startup
- Synchronize Eufy hardware settings only from complete property snapshots with confirmed write retries, prevent
  transient `RTSP` or `TCP` output errors from downgrading hardware encoders (and isolate fallback tests on GPU-less
  builders), disable Intel Quick Sync B-frames while pacing multi-camera grid keyframe bursts, remove the legacy flat
  `Frigate` mask fallback and warn once on missing cameras, reject oversized or stalled `HTTP` wake bodies early while
  closing keep-alive sockets on shutdown, and harden `WebSocket` command sends and schema negotiation
- Tolerate 15-second Wi-Fi TCP stalls on direct `RTSP` cameras without dropping the stream, skip viewer cooldown with a
  1-second reconnect after live drops, report passive background probes as connecting when viewers join, and skip direct
  `RTSP` cameras on synthetic test signals
- Coalesce concurrent camera telemetry polls into a single pass and rate-limit unforced offline `HomeBase` refreshes to
  once every `5` minutes while keeping viewer and wake recovery refreshes immediate
- Detect silently dropped `eufy-security-ws` connections with `WebSocket` handshake timeouts and periodic keepalive
  pings, and back off repeated reconnect attempts with jitter up to `60s`
- Wait for in-flight station stop commands and background snapshot saves up to a bounded deadline during graceful
  shutdown while clearing active viewer holds and ignoring new triggers
- Roll back `Frigate` event cooldown when event creation fails so follow-up detections can file immediately, and
  restore live status card rendering right after event creation instead of holding suppression across review lookups
- Isolate per-camera and per-step housekeeping failures with rate-limited error logs so one failing camera never
  starves sibling cameras, and exit non-zero on fatal uncaught exceptions so the container restarts cleanly
- Return an unknown activity status when `Frigate` event queries time out or fail so outages neither extend battery
  camera holds to their maximum duration nor trigger premature early sleep
- Soft-validate the `Frigate`, `go2rtc`, and `eufy-security-ws` versions on startup and log a warning without blocking
  readiness when a service is older than supported
- Align the stored Wi-Fi signal tier with the rounded status card reading, clear stale signal readings when a camera
  reports itself shut off, log refused state-machine transitions at debug level, guard version handshakes, and clear
  background timers on shutdown
- Split configuration, camera sub-models, station state, upstream clients, and stream orchestration into focused
  modules with encapsulated state, explicit log scopes, and reference guides for the media pipeline and upstream
  integrations
- Mirror the source hierarchy across isolated unit tests, split the locked acceptance and numbered regression suites
  into one-file-per-case directories, replace fixed test waits with fake timers, scope `CI` workflow permissions, and
  tighten commit, coupling, and hygiene checks
- Keep the bridge responsive while camera snapshots are decoded at startup and saved when a stream ends by running
  `ffmpeg` in the background with a kill timeout, decoding all snapshots in parallel, and writing each snapshot to a
  temporary file first so a failed or killed save never corrupts the previous one
- Detect Frigate Live View viewers with a single `go2rtc` request per poll for all cameras instead of one request per
  camera, so a slow or unreachable `go2rtc` no longer multiplies wake-detection delay by the camera count, and warn once
  when `go2rtc` answers with an unusable stream list instead of silently missing viewers
- Remove the duplicated container health check from the example `Compose` file so the image remains its only
  definition, and fail the documentation check when any `Compose` file defines one again
- **BREAKING:** Validate configuration value types, integer fields, service URL schemes, runtime log and
  hardware-acceleration modes, and unique safe camera identities at startup, and require a live post-validation process
  marker when the `HTTP` listener is disabled so invalid configurations never report healthy
- **BREAKING:** Simplify container health checks to return an immediate, dependency-free liveness response as soon as
  the `HTTP` listener binds on startup, removing `WebSocket` status from the health payload and shortening the
  container probe interval so services exit the starting state promptly
- Expose full upstream service, `HomeBase` station, stream session, encoder, viewer, backfill, and live sensor telemetry
  details on the runtime status endpoint while keeping the container health endpoint lightweight for frequent probes
- Surface root-cause `ffmpeg`, `RTSP` handshake, snapshot cache, `HTTP`, `WebSocket`, and `Eufy` command errors in logs
  instead of masking them behind generic `ffmpeg` exit footers, bare `fetch failed` or blank dual-stack socket errors,
  truncated validation responses, or generic stop reasons
- Deduplicate snapshot cache filenames whenever a camera's hardware serial matches its stream name, and automatically
  migrate existing duplicated cache files on startup
- Preserve the matched clip's hardware detection label and recognized person when extending long backfill `Frigate`
  events after transfer completion, even when an external wake request customized the event reason
- Serialize `HomeBase` backfill queue steps and pace database lookups per station across sibling cameras while allowing
  multiple `HomeBase` stations to query and download clips independently
- Abort in-flight `Frigate` event snapshot waits when a backfill download or live wake ends without decoded video so
  failed or preempted attempts do not post duplicate stale-snapshot events
- Preserve queued follow-on backfill jobs and active clip playback when an earlier backfill query expires or exhausts
  its database lookup attempts
- Allow sibling cameras on the same `HomeBase` to query and download backfill clips as soon as an earlier clip finishes
  transferring and is draining buffered frames from memory
- Allow `HomeBase` backfill clips up to `120s` to play to completion without being cut off by shorter live stream
  maximum duration caps
- Require at least one decoded video frame before treating a `HomeBase` backfill clip download as completed, timing out
  and retrying truncated or stalled transfers that only deliver un-decodable packets
- Preserve chronological event ordering across all camera modes when motion, hardware `RTSP` starts, or external wake
  requests arrive during active clip backfill playback, queuing follow-on clips or deferring full-duration live wakes
  until the current clip finishes
- Preserve settled clip queries, follow-up split-clip retry budgets, and flowing decoder tail frames across
  back-to-back `P2P` backfill downloads without matching incomplete in-progress recordings
- Expire stale hardware trigger state when clear events are lost or connections drop, reject timestamp-less clip
  records across timezones, tighten backfill state transitions, and log failed backfill query and cancel commands
- Enforce immutable released changelog sections, a post-release `dev` heading, and builder-stage container test
  isolation

## v0.0.2

- **BREAKING:** Detach the project from the original fork into a standalone codebase following a full code redesign
- **BREAKING:** Replace JSON configuration (`config.json`) with commented `config.yaml` (validated against the updated
  `YAML` schema), and fail fast in production when `config.yaml` is missing
- **BREAKING:** Move service endpoints and container runtime settings into prefixed environment variables (`BRIDGE_*`,
  `EUFY_WS_*`, `FRIGATE_*`, `GO2RTC_*`, `HA_WEBHOOK_URL`), rejecting service/runtime keys in `config.yaml` alongside
  removed keys (`$schema`, top-level `backfill_only`, `homebase_rtsp_url`, `rtsp_output_url` replaced by
  `rtsp_publish_url` / `GO2RTC_RTSP_URL`, and unprefixed `HTTP_PORT`)
- **BREAKING:** Reject invalid port environment variables and unset, malformed, or unclosed `${...}` placeholders at
  startup without exposing secrets (requiring `$${...}` for literal placeholders)
- **BREAKING:** Rename `card_theme` presets `icons` and `debug` to `minimal` (new default) and `hud`, remove
  `detailed` (unknown values warn and default to `minimal`), switch healthy `Asleep` indicators from green to calm
  white, hide temperature and last-active icons by default, raise the default low-battery threshold from `20%` to `30%`,
  and add a configurable `5%` purple critical battery threshold (`0 < critical < low <= 99%`)
- **BREAKING:** Fail `/api/wake` requests atomically with `404` when any comma-separated target is unknown, return
  `400` / `405` / `413` / `422` JSON errors for invalid inputs, unsupported methods, oversized bodies, or direct
  `RTSP`-only targets, and report `200` on `/healthz` during external outages or disabled HTTP listeners (`503` only on
  shutdown; check `ws_connected` in the response payload for WebSocket state)
- Redesign status cards with a backgroundless pill-and-dots `minimal` indicator, borderless smoked-obsidian `glance`
  capsules, circular `pebbles`, and a matte-slate diagnostic `hud` overlay across all seven card positions, featuring
  Lucide status and power-badge icons, sky-blue charging fills, scaled `hud` timers past `999s` through years, immediate
  `Disconnected` cards on startup even while `eufy-security-ws` is booting or unreachable, and refreshed `README`
  theme previews
- Support direct camera `RTSP` URLs for Eufy Baby (`E20` / `E21`) and standalone `RTSP` cameras without querying
  `eufy-security-ws`, streaming continuously without session timeouts, keeping active and idle feeds responsive in
  Frigate dashboard grids, maintaining cached sleeping snapshots, status cards, and automatic Frigate masks across
  camera power cycles, and warning on ignored options
- Keep camera `RTSP` streams online across `eufy-security-ws` and bridge restarts without restarting Frigate by
  preserving deep-standby cameras before initial battery telemetry arrives, keeping outbound `RTSP` encoders running
  while WebSocket, cloud-driver, and HomeBase connections recover, and separating `go2rtc` connectivity tracking from
  Frigate API health recovery
- Harden wake arbitration, battery swap recovery, and backfill downloads by recovering offline low-battery cameras
  after a `10%+` swap even within the low-battery threshold, scoping viewer-triggered offline HomeBase refreshes
  strictly to cameras gaining new single-camera live viewers, ignoring trailing hardware stream-start events within the
  `3s` post-sleep guard in backfill mode, upgrading queued or active backfill priority on mid-backfill external
  pre-wakes, protecting active clip downloads from view-only clears while preserving download state across queued clips,
  and canceling delayed wakes cleanly on WebSocket disconnect
- Redact embedded stream credentials containing `@` characters and escape line breaks in structured logs and `FFmpeg`
  error summaries, reconnect automatically with clean outage and recovery transitions while quieting repetitive retry,
  database query, and sub-step chatter at the default `info` level, and document health check behavior and non-root
  cache directory ownership (`UID` `1000`) in `README`
- Smooth Frigate multi-camera dashboard grid and continuous live streaming by sending `15 fps` keyframe bursts when new
  live viewers attach, draining due live frames immediately on decode to prevent drift lag, and capping `> 15 fps`
  `RTSP` camera feeds without duplicating low-rate night-vision frames
- Reduce multi-camera memory usage, harden `FFmpeg` process management, and improve test isolation by capping worker
  threads, input packet queues, `RTSP` probe sizes, and hardware frame pools, allocating status-card and live-frame
  buffers lazily, reusing a single per-camera decoder read buffer, bounding clip history and stalled queues, releasing
  settled transitions, preventing unspawned child handles from signaling the process group, backing off spawn errors,
  handling null-prototype test runner errors, and isolating test cache files
- Align the container runtime image with `Node.js` `22`, commit an `npm` lockfile for deterministic dependency installs,
  and enforce package, lockfile, and changelog release heading parity on tagged commits

## v0.0.1

- Add GitHub Actions continuous integration and container publishing for pull request verification, main-branch `dev`
  image builds, and versioned plus `latest` release images on GitHub Container Registry
- Recover automatically from Wi-Fi outages and wedged `HomeBase` sessions by reconnecting disconnected cloud drivers and
  stations on startup, refresh timeouts, and wake retries, recycling unresponsive station links without aborting sibling
  wakes, and regenerating missing `RTSP` stream addresses
- Replay `HomeBase 3` recorded clips from the opening frame at `15 fps` with sample-counted audio, chronological
  multi-clip queuing, background follow-up queries, mobile app stream isolation, and automatic download retries
- Support per-camera operating modes (`auto`, `rtsp`, `backfill`, `p2p`, and `custom`) with automatic Eufy Power Manager
  synchronization, parallel `HomeBase` `RTSP` streaming, priority-based `P2P` arbitration, and zero-delay same-station
  camera switching
- Extend active streams and Frigate event recordings across motion, AI, doorbell ring, radar, crying, and end-of-hold
  Frigate object detections while adopting external Home Assistant and Eufy mobile app wakes
- Conserve battery and reflect device availability by pausing a camera stream when its battery depletes or the device
  goes offline, resuming automatically on recharge or battery swap, shortening holds on low battery, blocking background
  polls and post-sleep trailing packets from waking sleeping cameras, and offering opt-in experimental stuck-spotlight
  protection
- Render frosted-glass status cards (`icons`, `minimal`, and `detailed`) and a live `debug` diagnostic `HUD` purely in
  JavaScript with anti-aliased text and Eufy-style icons, a 6-color palette (`Green` asleep vs `Grey` disconnected),
  persistent clean snapshots, and automatic Frigate motion and object masks
- Add a built-in `HTTP` server for container readiness checks, runtime configuration inspection, and paced external
  camera pre-wakes alongside Home Assistant webhook notifications and recognized face names
- Simplify configuration to require only the Eufy WebSocket URL, Frigate URL, and camera serials while auto-deriving
  `go2rtc` and `RTSP` addresses, validating settings and numeric bounds with an IDE `JSON` schema, and supporting legacy
  upstream configurations
- Support hardware-accelerated `H.264` video encoding (`vaapi`, `qsv`, `nvenc`, and `v4l2m2m`) with automatic software
  fallback and aspect-ratio-preserving scaling
- Govern camera sessions, backfill jobs, Frigate events, and decoders with strict state machines, state-prefixed
  structured logs, and pre-allocated media buffers
- Add a hermetic local Node.js toolchain with static type checking, dead-code and lint gates, documentation validators,
  and automated acceptance and unit test suites
