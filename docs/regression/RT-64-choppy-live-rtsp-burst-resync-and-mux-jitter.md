# `RT-64`: Choppy Live RTSP Burst Drops, Sub-2s RTCP Resync Drops & AAC Mux Clumping

- **Scope:** `constants.js`, `frame-pipeline.js`, `decoder.js`, `encoder.js`, `ffmpeg-args.js` - `AT-05`, `AT-18`
- **Cause:** Live `RTSP` streams visually froze on burned-in camera timestamps and jumped forward in both Frigate Live
  View and recorded segments due to three compounding media-pipeline bottlenecks upstream of `go2rtc`:
  1. `buildRtspDecoderArgs` buffered `1.0s` (`-analyzeduration 1000000 -probesize 524288`, `~15` frames) at startup and
     dumped it into `liveFrames` (`MAX_LIVE_BURST_FRAMES = 12`), evicting frames before `pushFrameToEncoder` drained due
     frames and leaving `liveFrames` permanently saturated (`11/12` queued, `0` headroom) so `1.2s` Wi-Fi `TCP`
     retransmission bursts dropped `8-11` frames (`~0.6-0.8s` timestamp jump).
  2. `buildRtspVideoFilter` only reset its Bresenham `select` target `ld(0)` when `t < ld(0) - 2`, silently dropping
     `0.1s-1.99s` of frames whenever an `RTCP` Sender Report shifted `PTS` backward by `< 2s`.
  3. `withRawYuvInput` defaulted `rawvideo` to `25 fps` (`40ms` timebase -> `[80, 80, 40] ms` `RTP` jitter), while
     `100ms` (`1,600`-sample = `1.5625`-frame) `PCM` audio ticks stalled `FFmpeg 7.1`'s mux scheduler into `[100, 0] ms`
     `RTP` packet clumps (`200ms` steady gaps and `500ms` gaps during `LIVE_HEARTBEAT_WRITE_MS`).
- **Fix:** Lowered `RTSP` decoder probe bounds to `128 KB` / `100ms`, drained due `liveFrames` before buffering new
  frames, raised `MAX_LIVE_BURST_FRAMES` to `30` (`2.0s` inside the existing `32`-frame pool) with `LIVE_FPS`-scaled
  `2x` catch-up pacing across `5..60 fps` (`DEFAULT_LIVE_FRAME_PACE_MS` and `LIVE_BURST_CATCHUP_PACE_MS`), tracked
  previous input `t` in `ld(2)` inside `buildRtspVideoFilter` so any backward `PTS` shift (`lt(t, ld(2) - 0.004)`)
  immediately resynchronizes without breaking `30 -> 15 fps` decimation, set `rawvideo` `-framerate <LIVE_FPS*6>` +
  `-enc_time_base 1/90000` + `-max_interleave_delta 1` paired with `-x264-params force-cfr=0` VFR VBV on `libx264` and
  `6x`-scaled CFR hardware VBV rate caps (`h264_qsv`, `h264_nvenc`, `h264_v4l2m2m`), set `-probesize 32
-analyzeduration 0` on `pipe:0`/`pipe:3` with `pipe:3` seeded ahead of video at `startEncoder` and scaled `rawvideo`
  `-thread_queue_size` (`2` at `<=15 fps`, `8` at `60 fps`) plus post-`drain`/burst wakeups and `>=6ms` inter-write
  spacing so sub-tick transitions never collide on `PTS`, aligned `AUDIO_TICK` to `64ms` (`1,024` samples = `1` `AAC-LC`
  frame at `16 kHz`), and tightened `LIVE_HEARTBEAT_WRITE_MS` to `200ms`.
