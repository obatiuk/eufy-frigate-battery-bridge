# `RT-66`: Fast 3s HomeBase RTSP Re-Wake & Video-Only RTSP Fallback

- **Scope:** `src/media/ffmpeg-args.js`, `src/media/decoder.js`, `src/domain/camera/stream-session.js`, `AT-05`,
  `AT-12`, `AT-16`, `AT-18`
- **Cause:** Five decoder and `RTSP` session gaps degraded color accuracy, packet resilience, flight-recorder telemetry,
  and `RTSP` stream continuity:
  1. `HD_BT709_COLORSPACE_PREFIX` (`colorspace=all=bt709:iall=bt709:fast=1:enable='gte(w\,1280)+gte(h\,720)'`) overrode
     explicit `BT.601` (`bt470bg` / `smpte170m`) VUI color tags on `>= 720p` streams, skipping `BT.601 -> BT.709`
     matrix conversion and shifting red and skin-tone hues.
  2. Video decoders (`buildP2pDecoderArgs`, `buildRtspDecoderArgs`) lacked `+discardcorrupt` and `-err_detect explode`,
     concealing corrupt mid-GOP P-slices into smeared frames instead of dropping them, while `buildRtspVideoFilter`
     forwarded backward `RTCP` Sender Report `PTS` shifts directly into the `rawvideo` muxer without monotonic clamping.
  3. On `RTSP` pull decoders, `-stats_period 0.5 -progress pipe:5` reported global mux `out_time_us` skewed by `pipe:4`
     audio `asetpts=N/(SR*10)/TB` or `N/A` values, `consumeDecoderProgressChunk` zeroed `P2P` `outTimeUs` on `NaN` or
     negative `out_time_us`, detached backfill sessions dropped compressed `pendingVideoPackets` and skipped `EOF`
     latching during `EAGAIN` spawn backoff, and `attachStderrLineTracer` leaked `Error opening output file ...`,
     `frame=`/`size=` status lines, and single-line `Task finished with error code` / `Terminating thread` wrappers.
  4. During mid-session `HomeBase` `RTSP` clip-boundary re-wakes (`rtspRewaking`), `evaluateRtspHealth` waited the full
     `10s` cold-wake interval before Retry `1` toggled `rtspStream: false -> true` even after `>= 3` consecutive
     non-zero `ffmpeg` handshake exits on an already-awake camera.
  5. When a `HomeBase` or direct `rtsp_url` stream advertised video-only `SDP` (`0` audio tracks) while `audio: true`,
     mapping `-map 0:a:0?` to `pipe:4` (`-f s16le`) exited pre-video with `Output file does not contain any stream`,
     marking direct `rtsp_url` cameras `Disconnected` via `rtspDropCallback` and looping `HomeBase` `RTSP` wakes until
     timeout.
- **Fix:** Deleted `HD_BT709_COLORSPACE_PREFIX` and passed pre-`-i` `-colorspace bt709` on `P2P` and `RTSP` video
  decoders so untagged streams default to `BT.709` while explicit `BT.601` HD and SD streams convert cleanly to
  limited-range `BT.709`. Enabled `-fflags +genpts+discardcorrupt -flags low_delay -err_detect explode` on video
  decoders (keeping `P2P` `AAC` on `+genpts`), prepended `setpts='if(isnan(PREV_OUTPTS),PTS,max(PTS,PREV_OUTPTS+1))'`
  ahead of `scaleFilter` in `buildRtspVideoFilter`, and set `-enc_time_base 1/90000` on `RTSP` `rawvideo` output.
  Replaced `RTSP` `-progress pipe:5` with per-stream `-stats_mux_pre:v:0 pipe:5 -stats_mux_pre_fmt:v:0 "{n} {pts}"`
  parsed in place with per-spawn `basePts` rebasing (`0 ms`, every `>= 500 ms`, and `'close'`), ignored `NaN`/`< 0`
  `out_time_us` on `P2P` `pipe:3`, queued detached backfill `pendingVideoPackets` and preserved `EOF` flushing across
  `EAGAIN` spawn backoff, tightened `DEC_STDERR` boilerplate and single-line secondary-wrapper filtering, shortened
  `RTSP` re-wake Retry `1` to `3s` (`RTSP_REWAKE_FAST_RETRY_MS`) once `rewakeHandshakeFailures >= 3` while keeping
  `<= 2` and cold wakes at `10s`, and latched `markRtspAudioAbsent(rtspUrl)` on pre-video
  `Output file does not contain any stream` to respawn immediately with `audioEnabled: false` (`pipe:4` `'ignore'`).
