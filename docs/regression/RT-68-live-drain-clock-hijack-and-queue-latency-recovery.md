# `RT-68`: Live Drain Clock Hijack, Standing Queue Latency Recovery & Trace Calibration

- **Scope:** `src/domain/camera.js`, `src/domain/camera/frame-pipeline.js`, `src/media/encoder.js`,
  `src/media/decoder.js`, `src/app.js`, `scripts/trace-tool.js`, `AT-05`, `AT-08`, `AT-16`, `AT-18`
- **Cause:** Production `.ebtr` flight-recorder traces after `RT-67` exposed two live playout regressions and five
  flight-recorder / offline-analyzer calibration gaps:
  1. `Camera.resolveEncoderWakeDelayMs()` still armed `drainTimer` (`TICK_DRAIN`) for `liveFrames` using
     `DEFAULT_LIVE_FRAME_PACE_MS` (`62 ms`, `16.13 fps`) whenever a routine `1.38 MB` `pipe:0` write emitted `'drain'`
     `~0.5 ms` later. Running live playout `7.5%` faster than `15.00 fps` CFR grid-snap pushed video PTS ahead of the
     `64 ms` `pipe:3` audio stream, causing FFmpeg's RTSP muxer interleaver to block `pipe:0` for `67-133 ms` every ~3
     frames (`17,901` `ENC_STDIN_DRAIN >= 50 ms` stalls and `7,428` backpressured skips in 29 minutes).
  2. With both camera input and CFR output locked to `15.00 fps`, a `24-45`-frame RTSP connect or Wi-Fi recovery burst
     left `liveFrames` permanently full (`1.6-3.0s` standing latency with zero headroom for subsequent bursts).
  3. `src/app.js` called `void initTraceSession(cams)` without awaiting before `ensureCameraEncodersStarted()`, dropping
     all boot-time `ENC_SPAWN` events (`0` captured in `trace-0.ebtr`).
  4. `scripts/trace-tool.js` aggregated `encDupFrames` and `encDropFrames` via `Math.max` (inheriting thousands of
     cumulative idle CFR duplicate frames onto short active sessions), searched `isStaticSourceHashRun()` only within
     `[runStartMono, runEndMono]` (missing queue-lagged `DEC_FRAME_OUT` matches across `liveFrames`), and flagged
     `7.5 fps` (`133.3 ms/frame`) `DEC_PROGRESS` steps at `130 ms`; meanwhile `ENC_STDERR` logged expected idle CFR
     `More than 1000/10000 frames duplicated` and Mesa `amdgpu` init notices, post-EOF backfill holds stayed tagged
     `LIVE_CARD` for `2s`, and `emitDecExitTrace()` zeroed `uptimeMs` and `frames`.
- **Fix:** Removed live `liveFrames` timer arming from `Camera.resolveEncoderWakeDelayMs()` so the unified `1000 /
LIVE_FPS` `stepVideoTicker` deadline clock owns steady live playout while `drainTimer` serves deferred `frameNew` and
  wallclock-anchored backfill deadlines only. Added sustained backlog latency thinning in `FramePipeline`
  (`LIVE_QUEUE_LATENCY_TARGET_FRAMES = 6`, `LIVE_QUEUE_SUSTAINED_TICKS = 30`, `LIVE_QUEUE_THIN_STRIDE = 4`, primed
  immediately on overflow) to recycle 1 oldest queued frame every 4 consumed ticks once a standing backlog persists,
  recovering real-time latency and burst headroom at exact `15.00 fps` CFR without `< 30 ms` sprints. Awaited
  `initTraceSession(cams)` before spawning encoders in `src/app.js`, filtered idle CFR duplicate and Mesa `amdgpu` lines
  from `ENC_STDERR`, tagged post-EOF backfill holds as `SCENE_TAGS.SNAPSHOT_FALLBACK`, populated `uptimeMs` and decoded
  `frames` in `emitDecExitTrace()`, switched `encDupFrames`/`encDropFrames` to `sumMonotonicSpawnDeltas()`, made
  `isStaticSourceHashRun()` queue-lag-aware (`3500 ms` lookback requiring `>= repeatCount` continuous matches), and
  raised `DEC_PTS_JUMP_PER_FRAME_MS` to `160 ms`.
