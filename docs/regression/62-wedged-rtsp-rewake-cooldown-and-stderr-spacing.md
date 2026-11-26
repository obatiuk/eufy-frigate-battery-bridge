# 62. Wedged HomeBase RTSP Re-Wake, Stuck Waking State & FFmpeg Status Spacing

- **Scope:** `src/domain/camera/states.js`, `src/domain/camera/stream-session.js`,
  `src/domain/camera/camera-coordinator.js`, `src/domain/camera.js`, `src/media/decoder.js`, `src/logger.js`,
  `src/services/eufy/station-recovery.js`, `src/services/eufy/telemetry-sync.js`,
  `src/services/orchestrator/context.js`, `src/services/orchestrator/event-router.js`,
  `src/services/orchestrator/housekeeping.js`, `src/services/orchestrator/wake.js`, `AT-03`, `AT-05`, `AT-07`, `AT-08`,
  `AT-09`, `AT-10`, `AT-11`, `AT-12`, `AT-15`
- **Cause:** Three defects combined during a `HomeBase` `RTSP` mid-stream stall and subsequent wakes: (1) After a camera
  decoded initial `RTSP` frames (`gotVideo = true`), stalled into `WAKING_RTSP` (`beginRtspRewake`), and hit
  `error/rtsp-wake-timeout`, `endSession()` requested `COOLDOWN` because `hadVideo` was `true`, but
  `ALLOWED_SESSION_TRANSITIONS` omitted `COOLDOWN` from `WAKING_RTSP` and `WAKING_P2P` - stranding the idle camera in
  `[WAKING_RTSP]` while `detachDecoderIfMatch()` left exited decoders in `HANDSHAKING` and `startRtspDecoder()`
  truncated re-wake stderr because `hasGotVideo()` stayed `true`. (2) When `HomeBase` kept `/live0` wedged open
  (`200 OK` with zero RTP packets) and echoed `'rtsp livestream started'` at `0ms` without waking the camera,
  `prepareRtspWakeAttempt()` bailed out on `hasGotVideo()` and skipped toggling `rtspStream: false -> true` whenever
  `rtspStreamUrl` was populated, `syncCameraRtspProperties()` did not restart an already-handshaking decoder on URL
  changes, `isMidStreamRetrigger()` and `prepareRtspRewake()` wiped safety-net backfill and blocked mid-session station
  recycle on retry 2+, and `handleRtspLivestreamStarted()` conflated `0ms` RPC echoes with genuine camera starts. (3)
  FFmpeg 7/8 `libavformat/rtsp.c` formats `RTSP` status replies as `method DESCRIBE failed: 404Stream Not Found` without
  a space after the status code and appends FFmpeg 8 filtergraph/encoder EOF cascade lines after protocol failures.
- **Fix:** Allowed `WAKING_RTSP | WAKING_P2P -> COOLDOWN`, transitioned exited decoders to `DETACHED` in
  `detachDecoderIfMatch()`, and keyed full `RTSP` stderr extraction on `!cam.isEstablishedRtspStream()`. Serialized
  `rtspStream: false -> true` toggles via `setCameraProperty()` and refreshed `rtspStreamUrl` via
  `refreshCameraRtspProperties()` (preserving `wakeTimedOutOffline` while sequencing `recordStationWakeTimeout()` first)
  on `RTSP` retry 1 and `error/rtsp-wake-timeout`, restarted unestablished `RTSP` decoders on URL updates, reset
  `heardFromDevice` and guarded safety-net backfill and `station` `'connect'` across mid-session re-wakes and station
  recycles, distinguished `start_rtsp_livestream` RPC echoes from delayed camera starts, and normalized `404Stream`
  spacing while stripping secondary FFmpeg 8 filter/encoder EOF wrapper lines.
