# Logging, priorities, and stream initiators

Read when: adding or changing a log line, a stop reason, or an `initiator=...` value.

## Structured Logging, Priorities & Stream Initiators

All log output in `src/` must use `log.debug()`, `log.info()`, `log.warn()`, or `log.error()` with
a camera state object (or `'bridge'` for global events) as the first argument so every line is formatted identically for
Grafana Alloy / Loki ingestion (`[LEVEL]` is right-padded inside the brackets to `5` characters via
`.padEnd(LOG_LEVEL_NAME_WIDTH)` so the `[camera]` / `[bridge]` block always starts at the same column, and every log
line across all 4 severity levels for a stateful `Camera`, `BackfillJob`, decoder, or event scope automatically prefixes
its current uppercase `[STATE]` badge; omitted only on raw `CameraConfig` startup cache logs before `Camera`
construction):

```text
YYYY-MM-DD HH:MM:SS - [INFO ] - [bridge] message
YYYY-MM-DD HH:MM:SS - [DEBUG] - [camera] [STATE] message
```

- **Timestamps:** Formatted via `formatLocalTimestamp()` (`YYYY-MM-DD HH:MM:SS`) using local `Date` getters (respecting
  `TZ`) with zero ICU locale dependencies so Grafana Alloy's ISO-8601 regex always matches.
- **Key-Value Context:** Lifecycle and stream interruption logs must include structured `key=value` pairs
  (`initiator=...`, `reason="..."`, `live=...s`, `gotVideo=...`, `lastVideoAgo=...`, optional `rewakes=N` on `SLEEP`
  when mid-session `RTSP` re-wakes occurred, `session=...`).

### Log Priority Levels

| Level   | Usage Guidelines                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| :------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ERROR` | Unrecoverable session or subsystem failures: startup `config.yaml` validation errors, initial `eufy-security-ws` or `ha-eufy-sdk-bridge` socket/`start_listening` failures, livestream start RPC failures (`initiator=eufy-ws` or `initiator=eufy-sdk`), all forced error `SLEEP` closures in `stop()` (`initiator=error/watchdog-timeout`, `error/rtsp-wake-timeout`, `error/download-failed`, `error/download-timeout`, `error/device-offline`, `error/eufy-disconnect`, `error/station-disconnect`), wedged FFmpeg encoder `stdin` (>10s backpressure), unexpected FFmpeg encoder exits or spawn failures, HTTP server listen errors, Frigate HTTP event creation errors, and uncaught callback/process exceptions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `WARN`  | Recoverable interruptions, fallbacks, or abnormal terminations: unsolicited `livestream stopped` from Eufy/camera while hold/view is still active (`initiator=eufy/camera`), initial edge-triggered Eufy backend (`eufy-security-ws` or `ha-eufy-sdk-bridge`)/Frigate/`go2rtc` outage disconnects before retries, exhausted backfill query attempts, backfill download RPC/timeout warnings before `stop()`, watchdog stall retries 1-3 (`initiator=bridge-watchdog`), `already_running` stale stream recovery (`eufy-ws`, `initiator=bridge/stale-stream`), late video/start events arriving after a session closed (`initiator=bridge`), hitting `stream_max_secs` or `view_max_secs` (`initiator=bridge-max-limit`, `initiator=bridge-view-limit`), offline camera or unreachable direct `RTSP` (`-> Disconnected`) transitions, hardware acceleration fallback to `libx264`, overriding existing Eufy camera `power_mode` or `streaming_quality` settings (printing existing settings alongside target overrides), Eufy camera `motionDetection=false` or disabled detection categories in `trigger_events`, Frigate events created without live video, Home Assistant webhook failures, `driver.poll_refresh` failures or wedged station `P2P` recycles (`eufy-ws`), outdated upstream service API versions, and invalid/contradictory config fallbacks. |
| `INFO`  | Key operational lifecycle milestones (quiet at steady-state): bridge and HTTP server startup/shutdown, restored startup camera snapshots, enabled flight recorder startup, Eufy backend (`eufy-security-ws` or `ha-eufy-sdk-bridge`) listening/reconnection, Frigate/`go2rtc`/HomeBase recovery, encoder startup, initial online camera telemetry and state transitions, RTSP URL discovery and `rtspStream` sync, battery economy mode transitions, `WAKE` / `WAKE [RTSP]` / `WAKE [BACKFILL DOWNLOAD]` / normal `SLEEP` transitions (appending optional `rewakes=N` when mid-session `RTSP` re-wakes occurred), rapid (`< 5s`), repeated (`rewakes >= 2`), or non-zero mid-session `RTSP` drop re-wakes (`rewakes=N`), direct `RTSP` standby transitions (`-> Asleep`), initial `first video` timing, shortened activity-cleared countdowns, mid-stream hold extensions, mid-stream codec changes (`initiator=camera-stream`), Frigate event creation, applied/deleted Frigate mask changes, and waking/blocked/direct viewer connections.                                                                                                                                                                                                                                                                                                                  |
| `DEBUG` | High-frequency, repeated retry, or sub-step diagnostic details (prefixed with `[STATE]` for stateful scopes): all 4 FSM transition logs (`session state`, `backfill state`, `decoder state`, `frigate event state`), Eufy backend socket `open` and repeated retry close/error attempts, routine telemetry refreshes, passive `5s` direct `RTSP` standby probe closures (`initiator=rtsp-direct-probe`), companion event deduplication, HomeBase database query attempts and raw query responses, intermediate backfill match/download-start/transfer-complete handoffs, non-shortening activity-cleared updates, initial `livestream started` events after `WAKE`, first non-rapid (`>= 5s`) clean (`code=0`) mid-session `60s` RTSP rotation (`rewakes=1`), RTSP retry polls, unchanged Frigate mask verifications, clean `livestream stopped` confirmations after `SLEEP` (`initiator=bridge/eufy`), in-band resolution changes, mid-flight `start_livestream` / `stream.start` cancellations when preempted (`initiator=bridge`), secondary viewer joins/cooldown skips, viewer disconnections, viewer queue clears, snapshot cache read/write operations, and flight recorder storage/probe initialization, adaptive window openings, sidecar cap hits, segment/run rotations, and session close counters.                                               |

## Stream Interruption & Lifecycle Initiators (`initiator=...`)

- `eufy-event`: Woken or hold-extended by a Eufy motion/person/pet/ring event.
- `eufy-ws` / `eufy-sdk`: Woken externally via the active Eufy backend (`eufy-security-ws` or `ha-eufy-sdk-bridge`) and
  adopted by the bridge, or logged on livestream start RPC failure.
- `api-wake`: Woken or extended via the `POST/GET /api/wake` or `/api/wake/:cameras` HTTP endpoint.
- `onvif-ptz`: Woken or hold-extended by an ONVIF Profile S (`/onvif/*`) or `POST /api/ptz/:camera` pan/tilt/preset
  command.
- `eufy/camera-event-end` / `eufy/rtsp-end` / `eufy/download-finished`: Cleanly ended by Eufy/HomeBase when the camera
  finishes its P2P event recording, RTSP stream, or post-event clip download.
- `eufy/camera`: Stream stopped by Eufy/HomeBase (`WARN` if hold/viewer is still active, or normal `INFO` `SLEEP` after
  hold/viewer expired).
- `viewer` / `viewer-preempt`: Woken, extended, or preempted by a human viewer connecting via `go2rtc`.
- `bridge-backfill`: Woken in `download` mode to replay a HomeBase event recording into Frigate
  (`device.start_download` on `eufy-ws`, `GET /recording/<sn>/<name>` on `eufy-sdk`), or used by `SIGUSR1` to free a
  non-motion `P2P` slot for test backfill.
- `bridge-probe` / `bridge-startup-probe`: Woken for initial startup snapshot capture and stopped once 2s of stable
  video is saved.
- `rtsp-direct-probe`: Passive `5s` background probe and `DEBUG` sleep closure on an idle direct `rtsp_url` camera when
  no video frame is returned.
- `rtsp-direct-end`: Direct `rtsp_url` stream ended or stalled after receiving video.
- `bridge-timer`: Normal `SLEEP` when both `hold_secs` and `view_linger_secs` timers expire.
- `bridge-early-sleep/eufy-cleared` / `bridge-early-sleep/quiet-timeout`: Closed early by optional battery saver once
  `idle_timeout_secs` has elapsed and Frigate confirms no active tracked objects.
- `bridge-arbitrator/motion-over-viewer` / `bridge-arbitrator/higher-priority-event` / `bridge-arbitrator/newer-motion`
  / `bridge-arbitrator/newer-viewer` / `bridge-arbitrator/live-over-download`: Active camera or backfill download
  preempted on the station P2P slot by a higher-priority or live request.
- `bridge-max-limit` / `bridge-view-limit`: Forced `SLEEP` upon reaching `stream_max_secs` or `view_max_secs`.
- `bridge`: Default `stop()` fallback, mid-wake cancellation when preempted/stopped, unsolicited video while inactive,
  or late `livestream started` arriving after a session closed.
- `bridge/eufy`: `DEBUG` confirmation when Eufy reports `livestream stopped` for an already-idle or stopping camera.
- `bridge/stale-stream`: Forced stop/restart when `eufy-security-ws` (`eufy-ws` only) reports `already_running` on a
  stale P2P session.
- `bridge-watchdog`: Stream stalled (`no_initial_video_after_wake` or `stream_stalled_mid_session`), triggering decoder
  reset and re-request (retries 1-3), or killing a wedged encoder process.
- `error/watchdog-timeout` / `error/rtsp-wake-timeout` / `error/download-failed` / `error/download-timeout`: Forced
  `ERROR` `SLEEP` after 3 failed P2P watchdog retries, 25s RTSP wake timeout, or failed/stalled clip download.
- `error/device-offline`: Forced `ERROR` `SLEEP` when the active Eufy backend reports a camera offline (`state != 1` or
  `0%` depleted battery while unplugged) during an active session.
- `error/eufy-disconnect` / `error/station-disconnect`: Forced `ERROR` `SLEEP` across active cameras when the active
  Eufy backend (`eufy-ws` or `eufy-sdk`) or station P2P connection (`eufy-ws`) drops.
- `camera-stream` / `ffmpeg-decoder`: Decoder reset triggered by an in-band video codec change (`H264` <-> `H265`) or
  unexpected FFmpeg decoder process exit.
- `system-shutdown`: Graceful stream stop on container `SIGTERM`/`SIGINT`.
