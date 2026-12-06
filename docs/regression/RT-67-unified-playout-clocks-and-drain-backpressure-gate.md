# `RT-67`: Unified Playout Clocks, `45`-Frame FIFO, Detach Guard & `50 ms` Drain Gate

- **Scope:** `src/domain/camera/frame-pipeline.js`, `src/media/encoder.js`, `src/media/decoder.js`, `AT-05`, `AT-16`,
  `AT-18`
- **Cause:** Four frame-playout, buffer-lifecycle, and flight-recorder interactions degraded live `RTSP`/`P2P` cadence
  and flooded adaptive traces:
  1. Five competing callers drove `pipe:0` video writes simultaneously (`setInterval(67ms)` at `14.925 fps`, a shared
     `33 ms` `liveCatchupTimer`, `20 ms` `50 fps` `LIVE_BURST_CATCHUP_PACE_MS` post-write/drain sprints, and synchronous
     `pushFrameToEncoder` double-calls on Burst Frames `1..N` inside `handleDecodedP2pFrame` and
     `handleDecodedRtspFrame`), while a `17 ms` `lastDrainAt` post-`'drain'` blackout remained active after `-fps_mode
cfr` grid-snap retired `rawvideo` input timebase collisions. Under `15 fps` `CFR` output, `50 fps` burst sprints
     dropped `70%` of sprinted frames inside `ffmpeg`'s `CFR` filter while `setInterval(67ms)` drifted behind `66.6667
ms` (`15.00 fps`) and `setInterval(64ms)` accumulated uncompensated event-loop lag.
  2. `armEncoderDrainTimer` passed `Date.now()` directly to `pushFrameToEncoder`, stranding queued burst or backfill
     frames when `libuv` woke a `setTimeout` `1 ms` early (`Date.now() === targetAt - 1`).
  3. `MAX_LIVE_BURST_FRAMES = 30` (`2.0s` at `15 fps`) and `DOWNLOAD_POOL_MAX_BUFFERS = 32` overflowed on `2.1-3.0s`
     Wi-Fi `TCP` retransmission stalls, while `FramePipeline.resetActiveFrames()` on mid-session `stopDecoder()` left
     `lastFrame` aliasing `liveFrameRing[0|1]` across re-wake Frame `0` overwrites and discarded queued `liveFrames`
     instead of recycling them into `downloadFramePool`.
  4. `emitEncStdinWriteTrace` called `triggerTraceWindow` whenever a `1.38 MB` `YUV420p` write set `writableNeedDrain`
     (which occurs routinely for `1-5 ms` on `64 KB` Linux pipes), and `handleBackpressuredEncoderTick` emitted
     `ENC_FRAME_SKIP (BACKPRESSURED)` without a `>= 50 ms` duration gate.
- **Fix:** Deleted `liveCatchupTimer`, `LIVE_BURST_CATCHUP_*`, `resolveLiveFramePaceMs`,
  `schedulePostWriteEncoderCatchup`, synchronous `decoder.js` Frame `1..N` `pushFrameToEncoder` calls (preserving `0 ms`
  Frame `0` wake commits), and the `17 ms` `lastDrainAt` blackout (the min-write-spacing helpers and `ENC_FRAME_SKIP`
  min-spacing reason were removed outright).
  Replaced `every(...)` media tickers in `startMediaTickers` with `ManagedTimer.after` deadline clocks
  (`stepVideoTicker` advancing `nextVideoDeadlineAt += 1000 / LIVE_FPS` and `stepAudioTicker` advancing
  `nextAudioDeadlineAt += AUDIO_TICK`, both resetting bidirectionally beyond `2x` step drift) and passed
  `Math.max(Date.now(), targetAt)` in `armEncoderDrainTimer`. Raised `MAX_LIVE_BURST_FRAMES` to `45` (`3.0s` at `15
fps`, with `DOWNLOAD_POOL_MAX_BUFFERS = 47`), copied `lastFrame` into lazy `snapshotHoldBuf` (reallocating if an
  in-flight backpressured `lastSent` aliases `snapshotHoldBuf`) and recycled queued `liveFrames` into
  `downloadFramePool` inside `resetActiveFrames()`, and recorded `backpressureSinceMonoMs` in `emitEncStdinWriteTrace`
  without opening the adaptive window while gating `triggerTraceWindow` and `ENC_FRAME_SKIP (BACKPRESSURED | ANOMALY)`
  in `handleBackpressuredEncoderTick` on `blockedMs >= 50` (preserving the `10s` wedged-pipe `SIGKILL` watchdog).
