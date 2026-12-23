# Stream lifecycle, priorities, RTSP, backfill, and multi-station rules

Read when: changing wake, arbitration, RTSP, P2P, backfill download (`BackfillState`, `BackfillPlayback`), Eufy event
routing (`src/session/{event-router,livestream-events,download-events}.js`), `DecoderLink` or `HoldWindow`
(`src/domain/camera/{decoder-link,hold-window}.js`), `LinkOutageTracker` (`src/domain/link-outage.js`), or the HTTP wake
API (`src/domain/camera/camera-wake-responses.js`, `src/api/routes/wake.js`).
Related: [ACCEPTANCE.md](ACCEPTANCE.md) section 3.1 concern map (`AT-01`..`AT-04`, `AT-15`, `AT-16` backfill;
`AT-05`, `AT-06`, `AT-08` `RTSP`/`P2P` wakes; `AT-06`, `AT-13` arbitration; `AT-09`, `AT-14` Live View; `AT-11`,
`AT-12` holds/caps; `AT-17` `/api/wake`), [architecture.md](architecture.md).

## Stream Lifecycle, Event Priority, RTSP, Backfill & Multi-Station Rules

- **Per-Station P2P Stream Arbitration (`arbitrate`, `getStationKey`):** Eufy HomeBase stations multiplex one active P2P
  stream (`activeMode === 'p2p'` or `'download'`) at a time per `stationSerial`. Standalone Wi-Fi cameras/doorbells
  (`stationSerial === cam.serial`) and multiple HomeBase stations are arbitrated independently with per-station
  transition locks (`Station.trackTransition`), allowing concurrent P2P streaming across distinct stations. Station wake
  pacing (`STATION_WAKE_PACING_MS = 2500ms`) spaces consecutive wake START commands on the same station to avoid
  radio collisions, but when a station P2P slot is released by a stopped session, any waiting camera on that station
  starts immediately with zero pacing delay (pacing still applies to external `/api/wake` requests and RTSP wakes).
- **HomeBase Native RTSP Ingestion (`use_rtsp`, `startRtspStream`, `startRtspDecoder`):** Automatically discovers
  `rtspStreamUrl` from `device.get_properties` on cameras with NAS/RTSP support, wakes the camera via
  `rtspStream=true` and `device.start_rtsp_livestream`, and streams them in `activeMode = 'rtsp'` concurrently
  alongside P2P cameras (`usesP2pSlot() === false`). Retries RTSP connection every `750ms` during the wake window,
  preserves active `ffmpeg` handshakes (`isRtspDecoderHandshaking`, `400ms..7500ms`), re-sends `start_rtsp_livestream`
  every `10s` (`DEFAULT_RTSP_RETRY_MS`, up to `5` retries, so a retry never restarts the camera's `7-8.5s` cold wake)
  when idle, immediately re-wakes (`0ms`, or `750ms` if `lastStartAt` was within `2s`, extending `motionUntil` to at
  least `20s`) on mid-session clip boundary drops (including active external `/api/wake` motion holds with
  `create_event: true` under `end_early: true` until the hold expires or subsequent Eufy motion clears, `RT-81`) -
  accelerating Retry `1` (`rtspStream: false -> true`) to `3s`
  (`RTSP_REWAKE_FAST_RETRY_MS`) once `>= 3` consecutive pre-video non-zero `DEC_EXIT`s occur during a mid-session
  re-wake while keeping `<= 2` failures and cold wakes at `10s` (`RT-66`) - latches video-only `RTSP` URLs
  (`audioEnabled: false`) if `SDP` advertises zero audio tracks (`RT-66`), and sleeps cleanly after `25s`
  (`initiator=error/rtsp-wake-timeout`) without falling back to `P2P`.
- **Standalone Direct RTSP Ingestion (`rtsp_url`, `beginRtspDirectProbeSession`, `recordRtspDirectProbeFailure`):**
  When explicit `rtsp_url` is set on a camera (`mode: "rtsp"` or `"auto"`), pulls `RTSP` video/audio directly from
  `rtsp_url` without Eufy backend RPCs or event subscriptions (`eufy-ws` or `eufy-sdk`),
  passively probing every `5s` while idle (`initiator=rtsp-direct-probe`, or reconnecting after `1s` when an
  established live session ends before resuming `5s` probe pacing) and immediately connecting or promoting an in-flight
  passive probe on viewer attach (`connecting direct RTSP stream`, never ignored or logged as
  `multi-camera dashboard grid view`, while keeping the `Asleep` or `Disconnected` card displayed until Frame 0
  decodes), using a `15s` TCP socket and mid-stream stall timeout (`-timeout 15000000`, `15s` `midStallMs`, with an `8s`
  initial probe cap) to ride through Wi-Fi TCP retransmissions, bypassing all session timeouts (`hold_secs`,
  `view_linger_secs`, `stream_max_secs`, `view_max_secs`, `idle_timeout_secs`, `view_cooldown_secs` / `COOLDOWN`, and
  Frigate hold polls) so active feeds stream continuously until the `RTSP` connection ends or drops, distinguishing
  reachable standby (`404 Not Found` -> `Asleep` White) from unreachable/powered-off (`Connection refused` / timeout ->
  `Disconnected` Grey), keeping the persistent `5 fps` snapshot encoder running during brief drops, pausing the encoder
  once continuous unreachability or `< 10s` flapping exceeds `offline_grace_secs` (`300s` default, `0` disables, tracked
  by `LinkOutageTracker` in `src/domain/link-outage.js`) so Frigate marks the camera offline while `5s` passive probes
  continue, and automatically restarting the encoder once a probe reaches `404` standby or sustains `>= 10s` of decoded
  video (with the same `offline_grace_secs` pause and automatic reconnect recovery on `HomeBase` station disconnects,
  while keeping encoders running during active Eufy backend outages).
- **Post-Event Clip Download Backfill (`backfill_enabled`, `backfill_only`, `processBackfillQueue`,
  `handleDatabaseQueryResult`):**
  - **Queueing & Priority Upgrade:** Triggered when a camera's station P2P slot is busy, an RTSP wake fails, a live
    stream stops before capturing `20%` of the configured clip/hold duration (`getSustainedLiveVideoCutoffMs()`, clamped
    to `3s..15s`), an active event-driven live session is preempted early before `motionUntil` (`AT-13`), or the camera
    uses `"backfill"` mode (`shouldBackfillOnlyOnEvent`). `queueEventBackfill` upgrades `pendingBackfill` in-place via
    `upgradeEvent` when companion `"person"`/`"identity person"`/`"ring"` events arrive after `"motion"`, and cancels
    the safety-net `pendingBackfill` only after `getSustainedLiveVideoCutoffMs()` (`20%` of hold/clip duration, clamped
    to `3s..15s`) of sustained live video (re-queuing `pendingBackfill` in `terminateSession` if the session is later
    preempted mid-event).
  - **Multi-Trigger Settlement & Per-Station Isolation:** `BackfillJob` tracks all active `state: true` trigger
    properties (`activeEvents`) so an early `state: false` on one companion property never marks recording finished
    early; `isReadyToQuery` waits `4s` (`BACKFILL_POST_CLEAR_SETTLE_MS`) after **all** active trigger properties clear
    (`markRecordingCleared`, or up to `Math.max(35000, holdMs + 4000)`, hard-capped at `124s` /
    `BACKFILL_MAX_TOTAL_RECORDING_WAIT_MS` = Eufy's `120s` max hardware clip length `+ 4s` settle from initial trigger
    `this.at`). `processBackfillQueue` serializes queue steps per canonical HomeBase station (`scheduleStationBackfill`,
    `resolveStationBackfillKey`) so multiple HomeBase stations query and download in parallel while pacing database
    queries at `4s` (`BACKFILL_QUERY_COOLDOWN_MS`) across sibling cameras with equal-priority round-robin tie-breaking
    (`compareBackfillPriority`), and scoping station P2P idle and `backfill_delay_secs` (`2s`) cooldown checks per
    station (`isStationIdleForBackfill`). The post-viewer cooldown (`view_cooldown_secs`) only guards pure viewer
    re-wakes and is bypassed whenever an unexpired Eufy hardware trigger (`<= 130s`) is active.
  - **Chronological Multi-Clip Query & Paced Playback (`eufy-ws`; `GET /recordings/<sn>`, `GET /recording/<sn>/<name>`
    MP4 on `eufy-sdk`):** Connects via `station.connect`, queries
    `station.database_query_by_date` and `station.database_query_latest_info` (via `needsLatestInfoBackfillQuery()`, up
    to `10` attempts / `BACKFILL_MAX_QUERY_ATTEMPTS`, including in the background while a previous clip is draining from
    RAM in `DRAINING_BACKFILL_TAIL`), queues matching `.zxvideo` clips chronologically (`oldest -> newest`, scheduling a
    follow-up query via `needsFollowUpClipQuery` if post-trigger activity extended `>= 15s` past the clip), retains
    initial `32 KB` decoder probe packets (`-fflags +genpts`) and sample-counted audio `PTS`
    (`asetpts=N/(SR*10)/TB`), keeps the sleeping snapshot flowing during the download handshake and immediately plays
    out `Frame 0..N` (up to `120s` / `MAX_DOWNLOAD_BUFFER_SECS` of video/audio, buffered and paced by
    `BackfillPlayback` in `src/domain/camera/backfill-playback.js` via `backfill.getPlayback()` with `30`-frame high /
    `10`-frame low decoder watermarks) at `15 fps` (`LIVE_FPS`) via
    `device.start_download` (`activeMode = 'download'`, `initiator = 'bridge-backfill'`, with download start readiness,
    stale download cancellation, and download video/audio packet forwarding handled in
    `src/session/download-events.js`), waits `800ms`
    (`BACKFILL_SNAP_DELAY_MS`) after `firstFrameAt` before filing the Frigate event, flushes the decoder
    (`flushDecoderInput`) on `'download finished'`, holds the final frame for `2.5s`
    (`DEFAULT_DOWNLOAD_POST_PLAYBACK_HOLD_MS`, or `0ms` while preserving the final frame across back-to-back clip
    continuation handshakes), and scales Frigate's event `duration` (`getEffectiveEventDurationSecs`, preserving the
    matched clip's hardware event label and recognized person via `getBackfillEventLabel` / `getBackfillEventPerson` on
    `'download finished'`). Any live `P2P`
    motion/event request on **another** camera sharing the HomeBase immediately preempts an active in-transfer download
    (`!downloadFinished`, `initiator = 'bridge-arbitrator/live-over-download'`), whereas viewer-only wakes
    (`isUrgentBackfillProtectedFrom`) and same-camera triggers or `/api/wake` requests never preempt an active backfill
    download (preserving strict chronological event order by queuing a follow-on `BackfillJob` or deferring a live wake
    via `schedulePostBackfillWake` / `status: "scheduled"` until playback completes), and once the `HomeBase 3` transfer
    completes (`downloadFinished: true`, draining from RAM), the camera releases the station `P2P` channel
    (`isOccupyingStationP2pChannel() === false`).
- **Camera & Event Priority Tiers (`getEffectivePriority`, `HoldWindow`):** Combines per-camera `priority` from
  `config.yaml` with built-in `EVENT_PRIORITIES` (`ring`: `+1000`, `identity person`: `+300`,
  `person`/`stranger`/`loitering`: `+200`, `package`: `+150`, `vehicle`/`pet`/`dog`: `+100`, `crying`/`sound`: `+50`,
  `radar`/`motion`: `+10`, plus optional `event_priorities` overrides and `+250` `API_WAKE_EVENT_PRIORITY` for
  `/api/wake`). Each `StreamSession` composes a `HoldWindow` (`session.getHold()`) owning motion and viewer hold
  timestamps (`motionUntil`, `viewUntil`, `viewSince`, `lastMotionAt`, `motionClearedAt`, `wantUntil`), mid-stream
  additive half-hold extensions (`computeTriggerHoldUntil`, `extendActiveHold`, `applyMotionHold`, `applyViewHold`),
  companion burst coalescing, and `end_early` clear shortening (`shortenHoldOnMotionClear`), while companion events
  arriving mid-stream upgrade `Camera`'s `eventPriority` in place.
- **Zero-Dwell Event Switching:** Higher-priority events (`pickScore > curScore`,
  `initiator=bridge-arbitrator/higher-priority-event`) and newer events on equal-priority cameras
  (`pickScore === curScore`, `initiator=bridge-arbitrator/newer-motion` when `view_has_priority` is `true`, or once the
  active camera's motion has cleared or stalled `>= 8s` without video) preempt the active camera immediately with a
  `250ms` P2P handover settle delay. Lower-priority cameras (`pickScore < curScore`) are blocked from preempting an
  active higher-priority event until its motion clears (`motionClearedAt > lastMotionAt`) or stalls (`>= 8s` without
  video).
- **Unified Playout Clocks & Drain-Aware Frame Pipeline (`live_fps: 15`, `idle_fps: 5`):** `startMediaTickers` drives
  video and audio on drift-compensated `ManagedTimer.after` deadline clocks (`66.667 ms` = `1000 / LIVE_FPS` video and
  `64.000 ms` = `AUDIO_TICK` audio, resetting bidirectionally on `> 2x` drift, `RT-67`). Multi-frame live TCP decode
  bursts buffer up to `45` frames (`3.0s` at `15 fps`) in `FramePipeline`'s `liveFrames` (`bufferLiveFrame`,
  `consumeNextLiveFrame`): Frame `0` commits immediately at `0 ms` on wake while Burst Frames `1..N` drain smoothly on
  the unified `66.667 ms` clock without `50 fps` catch-up sprints, `RTSP` pull decoders decimate `> 15 fps` inputs via
  a non-duplicating Bresenham VFR `select` filter (`buildRtspVideoFilter`), `.zxvideo` backfill downloads honor
  `metadata.videoFPS` in `BackfillPlayback` (`<= LIVE_FPS` native rate or zero-copy Bresenham decimation to `LIVE_FPS`
  via `acceptDecodedFrame` before pool buffer acquisition) and pace buffered frames on cumulative `1000 / playbackFps`
  wallclock deadlines (`resolveNextFrameAt`, `consumeBufferedFrame`, `RT-65`), live viewer
  keyframe bursts (`inBurst`) pace encoder writes at `15 fps` for sub-second `MSE` keyframe attach, and
  `enc.stdin.on('drain')` flushes pending `frameNew` frames or arms the exact next deadline (`Math.max(Date.now(),
targetAt)`) once the `1.38 MB` raw `YUV420p` pipe drains.
- **Immediate Snapshot Persistence (`lastFrame`, `/config/cache`):** `FramePipeline`'s `lastFrame` (`cam.setLastFrame`)
  and `Telemetry`'s `lastSeen` (`cam.touchLastSeen`) update in RAM on the first decoded frame of every live/backfill
  session (`lastFrame` also updates after `2s` on first-boot `startup_snapshot` probes). Clean un-overlayed `JPEG`
  frames are persisted to `/config/cache/<name>_snapshot_<YYYY-MM-DD_HH-MM-SS>.jpg` when `serial === name` (or
  `<name>_<serial>_snapshot_<YYYY-MM-DD_HH-MM-SS>.jpg` when they differ, automatically migrating legacy `last_*.jpg`
  files and removing superseded snapshots) when a session that decoded video (or is not a passive `rtsp-direct-probe`
  without video) stops (`stop()`, falling back to `os.tmpdir()` / `TMPDIR` if `BRIDGE_CACHE_DIR` is unwritable) so
  container restarts never need to wake cameras that already have a cached snapshot. While
  `cam.isSessionActive() && cam.hasGotVideo()`, the encoder holds the current session frame or cached `lastFrame` so
  preempted or stopping streams never flash the pre-stream `waking` card.
- **External Stream Adoption (`initiator=eufy-ws` / `initiator=eufy-sdk`) & HTTP Server (`BRIDGE_HTTP_PORT`,
  `startHttpServer`, `wakeCameraExternal`):** `RTSP` and `P2P` wakes initiated externally through the active Eufy
  backend (`eufy-security-ws` or `ha-eufy-sdk-bridge`) while inactive
  outside the `3s` post-sleep guard (`adoptExternalRtspWake`, `adoptExternalP2pWake`) are adopted for
  `getEventHoldMs()` / `holdMs` with Frigate event recording (`eventActive = true`, except in `"backfill"` mode where
  `'rtsp livestream started'` and trigger-paired `'livestream started'` backfill instead). The HTTP server exposes
  `POST/GET /api/wake` and `/api/wake/:cameras` (resolving `name`, `serial`, slugified `title`, comma-separated lists,
  and `all` via `CameraWakeResponses` / `API_WAKE_STATUSES` in `src/domain/camera/camera-wake-responses.js` and
  `src/api/routes/wake.js`, failing atomically with `404 CAMERA_NOT_FOUND` on any unknown token, rejecting direct
  `rtsp_url` cameras with `422 UNSUPPORTED_OPERATION` when targeted exclusively or skipping them as
  `status: "unsupported"` in mixed/`all` lists, validating URL encoding, JSON bodies `<= 16 KB` (`413`) within `5s`
  (`408`), `duration`/`create_event`/`reason`, HTTP methods `405`, and shutdown/WS/all-offline `503` states, with
  `RTSP`-first ordering, `2500ms` per-station pacing, burst coalescing, and `create_event: true` by default),
  `GET/HEAD /api/config` (`buildConfigPayload` exposing build `version`, Git `commit`,
  and sanitized effective runtime config with `null` for inapplicable fields), `GET/HEAD /api/status`
  (`buildStatusPayload` reading upstream service connectivity through the injected `StatusSources` port alongside
  `HomeBase` station `P2P` slot health, aggregate camera counts, and every configured camera's live session, encoder,
  viewer, event, backfill, trigger, and sensor telemetry state), and `GET/HEAD /health` + `/healthz` (dependency-free
  container `HEALTHCHECK` liveness fast-path bound
  immediately on startup and returning fixed-length `200` `{"ok":true}` while running or `503` `{"ok":false}` only on
  shutdown, with zero external service checks or camera scans; upstream `eufy_connected` and `uptime_secs` live on
  `GET /api/status`).
- **HomeBase Reboot & Wi-Fi Outage Self-Healing (`eufy-ws`; `ha-eufy-sdk-bridge` owns station recovery internally):**
  On initial `start_listening`, the bridge verifies `driver` and
  `station` connectivity (`driver.is_connected`, `station.is_connected`) and dispatches `driver.connect` and
  `station.connect` whenever disconnected. `onEvent` in `src/session/event-router.js` routes `source === 'station'`,
  `source === 'driver'`, trigger, and property-change events while delegating live `RTSP`/`P2P` stream lifecycle,
  external wake adoption, mid-session `RTSP` drop re-wakes (`handleRtspStreamDropped`), wedged-radio stops
  (`forceStopWedgedP2pRadio`), and live packet forwarding to `src/session/livestream-events.js`; `onEvent` handles
  `source === 'station'` events (`close`, `connection error`, `connect`), cleanly stopping active streams on that
  station (`initiator=error/station-disconnect`), scheduling periodic `station.connect` retries on
  `OrchestratorContext` (`scheduleStationReconnectTimer` in `src/session/context.js`) while disconnected, and resetting
  one-time hardware sync flags on reconnect so
  dropped property writes and missing `rtspStreamUrl` values are re-synchronized. If `driver.poll_refresh` times out
  (`no_reply`), the bridge skips stale cached property reads and recycles `driver.connect` and
  `station.disconnect -> station.connect` (`60s` cooldown when no station video is active). Non-timeout cloud errors
  (such as `driver_not_connected` during a `WAN` outage) preserve connected `LAN` `HomeBase` `P2P` sessions without
  `station.disconnect` recycling, load cached properties only for non-offline cameras, and suppress unforced cloud
  polls until the cloud driver reconnects (`RT-69`). On `'rtsp livestream
started'`, the bridge ensures the station is connected and toggles `rtspStream: false -> true` when `rtspStreamUrl` is
  empty without treating `HomeBase`'s immediate `'rtsp livestream started'` RPC echo on the current wake attempt as a
  camera reply; on `RTSP` wake or re-wake retry 1 (`10s` cold, or `3s` `RTSP_REWAKE_FAST_RETRY_MS` on mid-session
  re-wakes after `>= 3` pre-video non-zero `DEC_EXIT`s, `RT-66`) and `error/rtsp-wake-timeout` teardown, it cycles
  `rtspStream: false -> true` with a `500ms` settle pause (`cycleRtspStreamProperty`, deduplicated per camera so
  concurrent wakes wait for `rtspStream=true`, clearing `rtspEnabledChecked` if re-enable is skipped or fails, and
  `RTSPPropertyNotEnabledError` re-enables and retries once, `RT-70`) even when `rtspStreamUrl` is already populated,
  refreshes `device.get_properties`, and restarts any handshaking decoder if the URL changes so wedged `HomeBase`
  `/liveN` mounts reset cleanly; on `RTSP` wake
  retry 2+, `P2P` wake retries, or unresponsive wake timeouts, it recycles zombie station `P2P` sessions (`60s`
  cooldown) while suppressing self-inflicted station disconnect events, and ignores spurious `'rtsp livestream started'`
  events on cameras already streaming `P2P` video.
