# Media pipeline: FFmpeg encoders, decoders, hardware acceleration, and buffers

Read when: changing `src/media/encoder/*`, `src/media/decoder/*`, `src/infra/ffmpeg-args.js`,
`src/domain/camera/{decoder-link,frame-pipeline,backfill-playback,audio-queue}.js`, `src/infra/snapshot-cache.js`, or
hot-path frame/audio buffers.
Related: [architecture.md](architecture.md), [stream-lifecycle.md](stream-lifecycle.md),
[status-card-and-hud.md](status-card-and-hud.md), [ACCEPTANCE.md](ACCEPTANCE.md) (`AT-05`, `AT-06`, `AT-07`, `AT-08`,
`AT-14`, `AT-16`, `AT-18`).

## Persistent Per-Camera `RTSP` Encoder (`src/media/encoder/*`, `src/infra/ffmpeg-args.js`)

- **Continuous `RTSP` Restream Architecture (`startEncoder`, `buildEncoderArgs`, `FfmpegArgsBuilder`):** Each
  non-offline camera runs one persistent `ffmpeg` child process pushing TCP `RTSP` (`-max_delay 0 -f rtsp
-rtsp_transport tcp`, sending unbatched `AAC` `RTP` packets while keeping FFmpeg's default `10s` DTS interleaving)
  into `go2rtc` (`cfg.rtsp_publish_url` with `{name}` replaced by `cam.getName()`). Video enters on `pipe:0` as
  limited-range `BT.709` raw `YUV420p` frames (`W x H`, default `1280x720`, `-probesize 32 -analyzeduration 0
-use_wallclock_as_timestamps 1 -thread_queue_size <max(2, ceil(LIVE_FPS*2*0.064))> -f rawvideo -framerate <LIVE_FPS>
-pix_fmt yuv420p -color_range tv -colorspace bt709`, `2` at `<=15 fps` and `8` at `60 fps`, `withRawYuvInput`), snaps
  wallclock arrivals onto a strict `1 / LIVE_FPS` `CFR` grid (`buildCfrGridSnapFilter`: `settb=1/<LIVE_FPS>` + monotonic
  `setpts` with `+1` tick sub-tick advance, plus `-r <LIVE_FPS> -fps_mode cfr`), and when `audio: true`, sample-counted
  mono `s16le` PCM enters on `pipe:3` (`RATE` Hz, `-probesize 32 -analyzeduration 0 -thread_queue_size 8 -f s16le -ar
<RATE> -ch_layout mono`, seeded ahead of video Frame `0` at `startEncoder`, `withSilentOrPipeAudioInput`, `-c:a aac
-b:a 32k` without `aresample=async=1`).
- **Limited-Range `BT.709` Normalization & Resolution-Scaled VBV (`buildScaleFilter`, `withSingleFrameScaledYuvOutput`,
  `withSingleFrameJpegOutput`, `withH264Codec`, `resolveVbvScales`):** Live and backfill video decoders pass pre-`-i`
  `-colorspace bt709` and run `buildScaleFilter` (`:out_color_matrix=bt709:out_range=tv`, without `iall=bt709`) so
  untagged (`AVCOL_SPC_UNSPECIFIED`) streams default to `BT.709` while explicit `BT.601` (`bt470bg`/`smpte170m`) HD and
  SD streams convert cleanly to limited-range `BT.709` (`RT-66`). Snapshot saves and loads
  (`withSingleFrameJpegOutput` / `withSingleFrameScaledYuvOutput`) symmetrically convert `BT.709` `tv` <-> standard
  `JFIF` `BT.601` `pc` in planar `YUV` (`colorspace=...:dither=none`, scaling non-canvas JPEGs via
  `flags=lanczos+accurate_rnd+full_chroma_int:in_range=pc:out_range=pc`) without `swscale` intermediate-`RGB` chroma
  drift across `FFmpeg 7`/`8`, and every `withH264Codec` encoder mode stamps `-color_range tv -colorspace bt709
-color_primaries bt709 -color_trc bt709` VUI metadata (`RT-65`). Above `1280x720`, `resolveVbvScales` applies `1x`
  canvas pixel-area scaling (`Math.max(1, (W * H) / (1280 * 720))`) to target/max bitrates (`-b:v`, `-maxrate`,
  `-bufsize`) so `1080p`/`2K` canvases retain full motion headroom while `1280x720` stays at `2500k`/`3500k`.
- **Thread Footprint Bounds (`FfmpegArgsBuilder.withSingleFilterThreads`):** Every `ffmpeg` encoder and decoder sets
  `-filter_threads 1 -filter_complex_threads 1` (plus `-threads 2` on `libx264` and video decoders) so multi-core
  hosts running many cameras do not spawn dozens of idle filtergraph worker threads per process.
- **Unified Deadline Playout Clocks, Heartbeats & `MSE` Keyframe Bursts (`startMediaTickers`, `pushFrameToEncoder`):**
  - `startMediaTickers` runs two `ManagedTimer.after` deadline clocks (`stepVideoTicker` advancing `nextVideoDeadlineAt`
    by `1000 / LIVE_FPS` = `66.667 ms` at `15 fps`, and `stepAudioTicker` advancing `nextAudioDeadlineAt` by
    `AUDIO_TICK` = `64.000 ms`, `1,024` samples = exact `1` `AAC-LC` frame at `16 kHz`), resetting bidirectionally on
    `> 2x` step drift (`RT-67`). Decoder Frame `0` commits immediately at `0 ms` on wake, while Burst Frames `1..N`
    drain cleanly through the unified video deadline clock without `50 fps` catch-up sprints or competing `62 ms`
    live drain timers (`RT-68`). When a live burst leaves a sustained standing backlog above `6` frames for `30`
    consecutive consumed ticks (or after a `45`-frame overflow), `FramePipeline` gently thins and recycles `1` oldest
    queued frame every `4` consumed ticks to recover real-time latency and burst headroom while preserving smooth
    `15.00 fps` CFR output (`RT-68`).
  - While asleep, `shouldWriteEncoderFrame()` writes at `idle_fps` (`5` default, matching Frigate's `detect.fps` so
    identical frames compress to `~20-40 kbps`). Live streams pace at `live_fps` (`15` default, with a `200ms`
    `LIVE_HEARTBEAT_WRITE_MS` keepalive when source frames pause), while `.zxvideo` backfill playback
    (`BackfillPlayback` in `src/domain/camera/backfill-playback.js`) anchors frame advancement and post-drain wakeups to
    cumulative `1000 / playbackFps` wallclock deadlines (`resolveNextFrameAt`, `resolveEncoderWakeDelayMs`, `RT-65`),
    queuing per-frame `metadata.videoFPS` runs and re-anchoring deadlines across mid-clip framerate shifts, pacing
    `<= LIVE_FPS` clips (such as `10 fps` night vision) natively, and decimating `> LIVE_FPS` clips (`20/25/30 fps`) via
    zero-copy Bresenham selection (`acceptDecodedFrame`) before pool buffer acquisition.
  - Whenever a viewer connects (`registerNewViewer`) or the standby card transitions (`triggerKeyframeBurst`), `inBurst`
    temporarily forces `15 fps` output (`-g max(4, LIVE_FPS)`) so `go2rtc` `MSE` and `WebRTC` consumers receive an
    immediate `IDR` keyframe without multi-second startup lag.
- **Drain-Aware `stdin` Backpressure & Wedged-Pipe Watchdog:** When `enc.stdin.write()` returns `false`, the camera
  marks `stdin` backpressured and `enc.stdin.on('drain')` flushes overdue frames (`shouldDrainEncoderOnReady`) or
  schedules a bounded post-drain wakeup (`armEncoderDrainTimer`, passing `Math.max(Date.now(), targetAt)` so early
  `libuv` wakeups never strand deferred `frameNew` or wallclock-anchored backfill frames, while steady live `liveFrames`
  stay on `stepVideoTicker`, `RT-67`, `RT-68`). Adaptive flight-recorder windows and `ENC_FRAME_SKIP` backpressure
  anomalies gate on `>= 50ms` (`DRAIN_BACKPRESSURE_TRACE_GATE_MS`) so routine `1-5 ms` `64 KB` pipe drains stay silent.
  If `stdin` stays backpressured for more than `10s` (`ENCODER_WEDGED_TIMEOUT_MS`), `pushFrameToEncoder()` logs an
  `ERROR` (`initiator=bridge-watchdog, reason=encoder_stdin_backpressure`) and kills the wedged encoder
  (`killWedgedEncoder`) so the exit handler respawns it.
- **Exponential Restart Backoff & Offline Pause / Snapshot Seeding:**
  - Unexpected encoder exits or spawn errors schedule `scheduleEncoderRestartBackoff()` (`3s` base, doubling up to
    `30s`, resetting failures after `10s` of healthy uptime and firing `onEncoderDrop` so Frigate masks are re-verified
    once `go2rtc`/Frigate recovers).
  - When a camera is reported offline (`state != 1` or `0%` unplugged battery), `stopEncoder()` terminates the encoder
    and latches `OfflineState` so `go2rtc` and Frigate mark the camera stream offline instead of showing a misleading
    live feed (`AT-07`). On initial startup or after Frigate/`go2rtc` recovers, `seedOfflineCameraSnapshot()` briefly
    runs the encoder in keyframe-burst mode (`6s` `OFFLINE_SNAPSHOT_SEED_MS` once a `go2rtc` consumer attaches, capped
    at `30s` `OFFLINE_SNAPSHOT_MAX_WAIT_MS`) to push the last clean cached snapshot into Frigate before stopping again.

## Hardware Acceleration & Runtime Fallback (`BRIDGE_HWACCEL`, `buildVideoCodecArgs`, `FfmpegArgsBuilder`)

- **Supported Hardware Modes (`ACTIVE_HWACCEL`, `HWACCEL_DEVICE`, `withHwDevice`, `withH264Codec`):** Every mode
  prepends `buildCfrGridSnapFilter(LIVE_FPS)` to `-vf`, applies `1x` `resolveVbvScales` pixel-area bitrates, and
  appends `-r <LIVE_FPS> -fps_mode cfr`:
  - `vaapi`: `-init_hw_device vaapi=va:<device> -filter_hw_device va -vf <gridSnap>,format=nv12,hwupload -c:v h264_vaapi
-async_depth 1 -bf 0 -rc_mode VBR -b:v 2500k -maxrate 3500k -bufsize 3500k` (two-tier fallback to Constant QP
    `-qp 24` when `vaapiCqpFallback` latches, then software `libx264`)
  - `qsv`: `-init_hw_device qsv=hw:<device> -filter_hw_device hw -vf <gridSnap>,format=nv12,hwupload=extra_hw_frames=8
-c:v h264_qsv -bf 0 -global_quality 19 -maxrate 3500k -bufsize 3500k`
  - `nvenc`: `-vf <gridSnap> -c:v h264_nvenc -preset p3 -tune ull -pix_fmt yuv420p -cq 19 -maxrate 3500k -bufsize 3500k`
  - `v4l2m2m`: `-vf <gridSnap> -c:v h264_v4l2m2m -pix_fmt yuv420p -b:v 3000k`
  - Software default (`""` / `disabled`): `-vf <gridSnap> -c:v libx264 -threads 2 -preset veryfast -tune zerolatency
-pix_fmt yuv420p -crf 19 -maxrate 3500k -bufsize 3500k`
- **Two-Tier `VA-API` & Automatic `libx264` Fallback (`tryFallbackHwaccelEncoder`, `AT-18`):** If an `hwaccel` encoder
  exits within `5s` of spawn (`HWACCEL_FAIL_WINDOW_MS`), `vaapi` first checks `VAAPI_VBR_UNSUPPORTED_STDERR_REGEX`
  (`rc_mode`, `rate control`, `VBR.*not supported`, `Constant QP`) and retries after `1s`
  (`HWACCEL_FALLBACK_RESTART_MS`) with `vaapiCqpFallback` (`-qp 24`). If that Constant QP attempt exits within `5s`
  without matching `RTSP_NETWORK_STDERR_REGEX`, or if any `hwaccel` mode's rolling `stderr` tail
  (`attachStderrTailCollector`) matches `HWACCEL_FAILURE_STDERR_REGEX` (`vaapi`, `qsv`, `nvenc`, `v4l2m2m`, `hwupload`,
  `init_hw_device`, `/dev/dri`, `libva`, `cuda`, `mfx`, `AVHWDeviceContext`, `AVHWFramesContext`,
  `Device creation failed`, `Function not implemented`), `cam.disableHwaccel()` disables hardware encoding for that
  camera, logs a `[WARN ]` with the `ffmpeg` root cause, and restarts on software `libx264` after `1s`. On bridge
  shutdown, `stopEncoderProcess()` sends `SIGTERM` followed by a `2s` `SIGKILL` escalation timer if `ffmpeg` does not
  exit promptly.

## Per-Session `P2P` & `RTSP` Decoders (`src/media/decoder/*`)

- **Decoder Backpressure FSM & Detached Backfill Queue (`DECODER_STATES`, `DecoderLink`):** Each `StreamSession`
  composes a `DecoderLink` (`session.getDecoder()`) tracking its active session decoder across
  `DETACHED -> HANDSHAKING -> DECODING (<-> PAUSED_BACKPRESSURE) -> FLUSHING_EOF -> DETACHED` (plus `* -> DETACHED`).
  Compressed `P2P` packets queue and drain in place via `enqueueOrWriteVideoPacket`, `enqueueOrWriteAudioPacket`, and
  `drainPendingInput` (also queueing detached backfill `pendingVideoPackets` and preserving `EOF` flushing across
  `EAGAIN` spawn backoff, `RT-66`), while backfill RAM backpressure pauses/resumes `decoder.stdout` (`pauseStdout`,
  `resumeStdout`) so fast `.zxvideo` bursts never drop decoded frames.
- **Decoupled `P2P` Annex-B & Backfill Video + `AAC` Audio Decoders (`startDecoder`, `buildP2pDecoderArgs`,
  `buildP2pAudioDecoderArgs`):**
  - Spawns a dedicated video `ffmpeg` child (`stdio: ['pipe', 'pipe', 'pipe']`: `pipe:0` compressed `h264`/`hevc` video,
    `pipe:1` raw `YUV420p` stdout, `pipe:2` stderr tail, plus `pipe:3` progress when tracing, ignoring `NaN`/`< 0`
    `out_time_us`) with pre-`-i` `-colorspace bt709`, `-fflags +genpts+discardcorrupt -flags low_delay -err_detect
explode` (dropping damaged mid-GOP P-slices instead of smearing them, while deliberately omitting `+nobuffer` so
    `avformat_find_stream_info` retains initial `32 KB` probed keyframe packets and never drops Frame `0`, `RT-66`),
    and `-probesize 32768 -analyzeduration 0`.
  - When `audio: true`, spawns a standalone lightweight `AAC` `ffmpeg` child (`-fflags +genpts -flags low_delay
-probesize 1024 -analyzeduration 0 -f aac -i pipe:0 -ar <RATE> -ac 1 -f s16le pipe:1`) paired with the video child
    inside a `P2pDecoderPair` (`audioStdin` / `audioStdout`, wired before `attachDecoder()` drains pre-keyframe packets)
    so sparse `8-16 kbps` `HomeBase 3` `AAC` bursts can never stall the video muxer scheduler mid-clip (`RT-63`).
    Single-input `RTSP` pull decoders retain `-af asetpts=N/(SR*10)/TB` (`DEC_PCM_PTS_FILTER`) on `pipe:4`.
- **Keyframe Gate, In-Band Codec Switches & Clean EOF Tail Drain (`onVideo`, `flushDecoderInput`,
  `handleP2pDecoderExit`):**
  - Live `P2P` streams wait for an Annex-B keyframe parameter set (`isKeyPacket`: `HEVC` `VPS=32`/`SPS=33` or `H.264`
    `SPS=7` within the first `4 KB`) before spawning `ffmpeg` so the decoder never initializes on mid-GOP P-slices
    (backfill downloads spawn immediately on packet `0`).
  - If `videoEvent.metadata.videoCodec` switches mid-session (`H264` <-> `H265`), `onVideo()` stops and respawns the
    decoder (`initiator=camera-stream`); in-band resolution changes update `updateStreamFormat` without restarting.
  - On `'download finished'`, `flushDecoderInput()` closes the video `stdin` and audio `audioStdin` pipes
    (`markInputEnded`) so `ffmpeg` flushes trailing reorder-buffer frames to `pipe:1` before exiting. If
    `decoder.stdout` is still open or paused or standalone `AAC` `EOF` audio is still draining when video `'exit'` fires
    (`shouldDeferDetachOnExit`, `P2pDecoderPair.shouldWaitForAudioEof`), `handleP2pDecoderExit()` resumes
    `stdout` and waits for both outputs to close (with a `5s` audio flush cap) before detaching. Forced `stopDecoder()`
    calls signal both children with `SIGTERM` followed by a `2s` `SIGKILL` timer (`DECODER_SIGKILL_DELAY_MS`).
- **`HomeBase` & Direct `RTSP` Pull Decoder (`startRtspDecoder`, `buildRtspDecoderArgs`, `buildRtspVideoFilter`):**
  - Pulls TCP `RTSP` with pre-`-i` `-colorspace bt709`, `-fflags +genpts+discardcorrupt -flags low_delay -err_detect
explode`, `-rtsp_transport tcp -timeout 5000000` on `HomeBase` `RTSP` (or `-timeout 15000000` on direct `rtsp_url`
    cameras to tolerate Wi-Fi TCP retransmissions), `-probesize 131072 -analyzeduration 100000`, URL fragments stripped
    (`stripRtspUrlFragment`), `-enc_time_base 1/90000` on `rawvideo` output, and optional audio mapping (`0:a:0?`). When
    tracing is enabled, per-stream `-stats_mux_pre:v:0 pipe:5 -stats_mux_pre_fmt:v:0 "{n} {pts}"` reports pure video
    progress rebased per spawn instead of audio-skewed global `-progress` timestamps (`RT-66`).
  - Prepends a non-duplicating Bresenham VFR `select` filter (`buildRtspVideoFilter`) plus monotonic clamping
    (`setpts='if(isnan(PREV_OUTPTS),PTS,max(PTS,PREV_OUTPTS+1))'`) ahead of Lanczos scaling/padding (`buildScaleFilter`,
    `0x1c1c1c` pillarbox/letterbox bars when `preserve_aspect_ratio: true`) so `20/25/30 fps` cameras decimate to
    `<= LIVE_FPS` before rawvideo output, `<= LIVE_FPS` feeds (such as `10 fps` IR night vision) pass through untouched
    with zero Frame `0` lookahead delay, and backward `RTCP` Sender Report `PTS` shifts (`lt(t,ld(2)-0.004)`) reset
    cleanly without non-monotonic mux timestamps (`RT-64`, `RT-66`).
  - If a video-only `RTSP` stream fails pre-video with `Output file does not contain any stream`, `markRtspAudioAbsent`
    latches the URL and respawns immediately with `audioEnabled: false` (`pipe:4` `'ignore'`, `RT-66`). Otherwise it
    retries exited `RTSP` handshakes every `750ms` (`RTSP_RETRY_DELAY_MS`, or exponential backoff up to `15s` on spawn
    errors) and notifies `rtspDropCallback` immediately when an established or direct `RTSP` stream drops.

## Zero-Allocation Hot-Path Buffers & Snapshot Persistence

- **`StatusCard` & Overlay Scratch Rings (`src/domain/status-card.js`, `src/overlay/yuv-canvas.js`):** `StatusCard`
  pre-allocates `asleep` (`1.38 MB` `FRAME` `YUV420p` at `1280x720`) at construction, lazy-allocates `waking`, `busy`,
  and the 2-slot `liveOverlayBufs` ring on first use, and mutates them in place on card redraws; when an encoder pipe
  is backpressured with a card buffer in flight, `acquireRenderTarget` renders into a lazy `_spareCardBuf` and
  `setRenderedFrames` swaps references so in-flight pipe writes are never mutated before `'drain'`. `yuv-canvas.js`
  reuses module-level `blurScratch`, `regionScratch`, and `bgCanvasScratch` planes.
- **Decoder & Playback Frame Pools (`src/domain/camera/frame-pipeline.js`, `backfill-playback.js`):**
  `attachDecoderStreams()` chunks `pipe:1` reads into one reusable `1.38 MB` `decoderReadBuf` per camera inside
  `FramePipeline`; live frames alternate across a 2-slot `liveFrameRing`, Wi-Fi/TCP decode bursts queue up to `45`
  frames (`3.0s` at `15 fps`, `MAX_LIVE_BURST_FRAMES`) in `liveFrames` backed by `downloadFramePool` (capped at `47`
  reusable buffers, `DOWNLOAD_POOL_MAX_BUFFERS`), and `resetActiveFrames()` copies `lastFrame` into a lazy
  `snapshotHoldBuf` (reallocating if an in-flight backpressured `lastSent` aliases it) while recycling queued
  `liveFrames` into `downloadFramePool` (`RT-67`). `.zxvideo` downloads (up to `120s` / `MAX_DOWNLOAD_BUFFER_SECS`,
  queued in `BackfillPlayback.frames` between `30`/`10` high/low decoder watermarks) share the same pool so steady-state
  streaming performs zero `1.38 MB` heap allocations.
- **O(1) PCM `AudioQueue` (`src/domain/camera/audio-queue.js`):** Caps queued PCM at `1s` for live streams (`120s`
  during backfill downloads), slices exact `AUDIO_CHUNK` subarrays from the head chunk without `Buffer.concat`, and
  when a `64ms` tick straddles two chunks copies into a pre-sliced `32`-slot contiguous ring (`outRingBuf` / `outRing`,
  `64 KB` at `2,048 B`/tick matching the `pipe:3` `highWaterMark`) so in-flight writes are never overwritten before
  drain (returning `SILENCE` while muted before backfill Frame `0` or when underflowed).
- **Async Snapshot Cache (`src/infra/snapshot-cache.js`, `FfmpegArgsBuilder`):** Decodes the newest timestamped `JPEG`
  file per camera (`<name>_snapshot_<YYYY-MM-DD_HH-MM-SS>.jpg`, or
  `<name>_<serial>_snapshot_<YYYY-MM-DD_HH-MM-SS>.jpg` when `name !== serial`, migrating pre-rename same-serial
  snapshots and legacy `last_*.jpg` files while pruning superseded snapshots) in parallel background `ffmpeg` processes
  (`withSingleFrameScaledYuvOutput`) at startup with kill timeouts, logs the restored snapshot timestamp and relative
  age at `INFO`, and persists clean un-overlayed `JPEG` snapshots (`withRawYuvInput` + `withSingleFrameJpegOutput`) on
  session stop via atomic temp-file renames (`TMPDIR` fallback if `BRIDGE_CACHE_DIR` is unwritable).
