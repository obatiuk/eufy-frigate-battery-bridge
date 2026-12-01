# Media pipeline: FFmpeg encoders, decoders, hardware acceleration, and buffers

Read when: changing `src/media/encoder.js`, `src/media/decoder.js`, `src/media/ffmpeg-args.js`,
`src/domain/camera/frame-pipeline.js`, `src/domain/camera/audio-queue.js`, `src/overlay/snapshot-cache.js`, or hot-path
frame/audio buffers.
Related: [architecture.md](architecture.md), [stream-lifecycle.md](stream-lifecycle.md),
[status-card-and-hud.md](status-card-and-hud.md), [ACCEPTANCE.md](ACCEPTANCE.md) (`AT-05`, `AT-06`, `AT-07`, `AT-08`,
`AT-14`, `AT-16`, `AT-18`).

## Persistent Per-Camera `RTSP` Encoder (`src/media/encoder.js`, `src/media/ffmpeg-args.js`)

- **Continuous `RTSP` Restream Architecture (`startEncoder`, `buildEncoderArgs`, `FfmpegArgsBuilder`):** Each
  non-offline camera runs one persistent `ffmpeg` child process pushing TCP `RTSP` (`-f rtsp -rtsp_transport tcp
-fps_mode passthrough -enc_time_base 1/90000 -max_interleave_delta 1`, flushing encoded video packets immediately
  instead of holding `2` frames waiting on `64ms` `AAC` interleaving, `RT-65`) into `go2rtc` (`cfg.rtsp_publish_url`
  with `{name}` replaced by `cam.getName()`). Video enters on `pipe:0` as limited-range `BT.709` raw `YUV420p` frames
  (`W x H`, default `1280x720`, `-color_range tv -colorspace bt709 -probesize 32 -analyzeduration 0
-use_wallclock_as_timestamps 1 -thread_queue_size <max(2, ceil(LIVE_FPS*2*0.064))> -framerate <LIVE_FPS*6>`, `2` at
  `<=15 fps` and `8` at `60 fps`, `withRawYuvInput`), and when `audio: true`, mono
  `s16le` PCM enters on `pipe:3` (`RATE` Hz, `-probesize 32 -analyzeduration 0 -thread_queue_size 8`, seeded ahead of
  video Frame `0` at `startEncoder`, `withSilentOrPipeAudioInput`, `-af aresample=async=1 -c:a aac -b:a 32k`).
- **Limited-Range `BT.709` Normalization & Resolution-Scaled VBV (`buildScaleFilter`, `withSingleFrameScaledYuvOutput`,
  `withSingleFrameJpegOutput`, `withH264Codec`, `resolveVbvScales`):** Live/backfill decoders (`buildScaleFilter`)
  prepend `colorspace=all=bt709:iall=bt709:fast=1:enable='gte(w\,1280)+gte(h\,720)'` ahead of
  `:out_color_matrix=bt709:out_range=tv` so untagged (`AVCOL_SPC_UNSPECIFIED`) `>= 720p` streams bypass erroneous
  `swscale` `bt601 -> bt709` RGB round-trips while explicit `< 720p` SD streams convert cleanly. Snapshot saves and
  loads (`withSingleFrameJpegOutput` / `withSingleFrameScaledYuvOutput`) symmetrically convert `BT.709` `tv` <->
  standard `JFIF` `BT.601` `pc` in planar `YUV` (`colorspace=...:dither=none`, scaling non-canvas JPEGs via
  `flags=lanczos+accurate_rnd+full_chroma_int:in_range=pc:out_range=pc`) without `swscale` intermediate-`RGB` chroma
  drift across `FFmpeg 7`/`8`, and
  every `withH264Codec` encoder mode stamps `-color_range tv -colorspace bt709 -color_primaries bt709 -color_trc bt709`
  VUI metadata (`RT-65`). Above
  `1280x720`, `resolveVbvScales` scales `VBV` `-maxrate`/`-bufsize` proportionally with `W * H` so `1080p`/`2K` canvases
  retain full motion headroom while `1280x720` stays at `3500k`.
- **Thread Footprint Bounds (`FfmpegArgsBuilder.withSingleFilterThreads`):** Every `ffmpeg` encoder and decoder sets
  `-filter_threads 1 -filter_complex_threads 1` (plus `-threads 2` on `libx264` and video decoders) so multi-core
  hosts running many cameras do not spawn dozens of idle filtergraph worker threads per process.
- **Frame Pacing, Heartbeats & `MSE` Keyframe Bursts (`startMediaTickers`, `pushFrameToEncoder`):**
  - A shared video ticker runs every `Math.round(1000 / LIVE_FPS)` ms (`~67ms` at `15 fps`, plus a mid-tick catch-up
    timer for `>= 2` queued live burst frames or pending backfill frame deadlines) alongside a `64ms` audio ticker
    (`AUDIO_TICK`, `1,024` samples = exact `1` `AAC-LC` frame at `16 kHz`, writing `AUDIO_CHUNK` bytes or `SILENCE`).
  - While asleep, `shouldWriteEncoderFrame()` writes at `idle_fps` (`5` default, matching Frigate's `detect.fps` so
    identical frames compress to `~20-40 kbps`). Live streams pace at `live_fps` (`15` default, with a `200ms`
    `LIVE_HEARTBEAT_WRITE_MS` keepalive when source frames pause), while `.zxvideo` backfill playback anchors frame
    advancement and post-drain wakeups to cumulative `1000 / playbackFps` wallclock deadlines (`resolveNextFrameAt`,
    `resolveEncoderWakeDelayMs`, `RT-65`), queuing per-frame `metadata.videoFPS` runs and re-anchoring deadlines across
    mid-clip framerate shifts, pacing `<= LIVE_FPS` clips (such as `10 fps` night vision) natively, and decimating
    `> LIVE_FPS` clips (`20/25/30 fps`) via zero-copy Bresenham selection (`acceptDecodedFrame`) before pool
    buffer acquisition.
  - Whenever a viewer connects (`registerNewViewer`) or the standby card transitions (`triggerKeyframeBurst`), `inBurst`
    temporarily forces `15 fps` output (`-g max(4, LIVE_FPS)`) so `go2rtc` `MSE` and `WebRTC` consumers receive an
    immediate `IDR` keyframe without multi-second startup lag.
- **Drain-Aware `stdin` Backpressure & Wedged-Pipe Watchdog:** When `enc.stdin.write()` returns `false`, the camera
  marks `stdin` backpressured and `enc.stdin.on('drain')` records the drain timestamp and either flushes immediately or
  schedules a bounded post-drain wakeup (`shouldDrainEncoderOnReady`, gating `isFrameNew()` on
  `hasClearedMinWriteSpacing`, and `armEncoderDrainTimer`) without waiting for the
  next coarse ticker cycle. If `stdin` stays backpressured for more than
  `10s` (`ENCODER_WEDGED_TIMEOUT_MS`), `pushFrameToEncoder()` logs an `ERROR` (`initiator=bridge-watchdog,
reason=encoder_stdin_backpressure`) and kills the wedged encoder (`killWedgedEncoder`) so the exit handler respawns it.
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

- **Supported Hardware Modes (`ACTIVE_HWACCEL`, `HWACCEL_DEVICE`, `withHwDevice`, `withH264Codec`):**
  - `vaapi`: `-init_hw_device vaapi=va:<device> -filter_hw_device va -vf format=nv12,hwupload -c:v h264_vaapi
-async_depth 1 -bf 0 -qp 18`
  - `qsv`: `-init_hw_device qsv=hw:<device> -filter_hw_device hw -vf format=nv12,hwupload=extra_hw_frames=8 -c:v
h264_qsv -bf 0 -global_quality 19 -maxrate 21000k -bufsize 3500k` (`3500k` standalone, scaled `6x` in
    `buildEncoderArgs` to match `-framerate <LIVE_FPS*6>`)
  - `nvenc`: `-c:v h264_nvenc -preset p3 -tune ull -pix_fmt yuv420p -cq 19 -maxrate 21000k -bufsize 3500k` (`3500k`
    standalone, scaled `6x` in `buildEncoderArgs`)
  - `v4l2m2m`: `-c:v h264_v4l2m2m -pix_fmt yuv420p -b:v 18000k` (`3000k` standalone, scaled `6x` in `buildEncoderArgs`)
  - Software default (`""` / `disabled`): `-c:v libx264 -threads 2 -preset veryfast -tune zerolatency -pix_fmt yuv420p
-crf 19 -maxrate 3500k -bufsize 3500k -x264-params force-cfr=0` (VFR timestamp-delta VBV rate control)
- **Automatic `libx264` Fallback (`AT-18`):** If an `hwaccel` encoder exits within `5s` of spawn
  (`HWACCEL_FAIL_WINDOW_MS`) and its rolling `stderr` tail (`attachStderrTailCollector`) matches
  `HWACCEL_FAILURE_STDERR_REGEX` (`vaapi`, `qsv`, `nvenc`, `v4l2m2m`, `hwupload`, `init_hw_device`, `/dev/dri`,
  `libva`, `cuda`, `mfx`, `AVHWDeviceContext`, `AVHWFramesContext`, `Device creation failed`,
  `Function not implemented`), `cam.disableHwaccel()` disables hardware encoding for that camera, logs a `[WARN ]`
  with the `ffmpeg` root cause, and restarts on software `libx264` after `1s` (`HWACCEL_FALLBACK_RESTART_MS`). On
  bridge shutdown, `stopEncoderProcess()` sends `SIGTERM` followed by a `2s` `SIGKILL` escalation timer if `ffmpeg`
  does not exit promptly.

## Per-Session `P2P` & `RTSP` Decoders (`src/media/decoder.js`)

- **Decoder Backpressure FSM (`DECODER_STATES`):** Each `Camera` tracks its active session decoder across
  `DETACHED -> HANDSHAKING -> DECODING (<-> PAUSED_BACKPRESSURE) -> FLUSHING_EOF -> DETACHED` (plus `* -> DETACHED`).
  Compressed `P2P` packets queue and drain via `enqueueOrWriteVideoPacket`, `enqueueOrWriteAudioPacket`, and
  `drainPendingDecoderInput`, while backfill RAM backpressure pauses/resumes `decoder.stdout` (`pauseDecoderStdout`,
  `resumeDecoderStdout`) so fast `.zxvideo` bursts never drop decoded frames.
- **Decoupled `P2P` Annex-B & Backfill Video + `AAC` Audio Decoders (`startDecoder`, `buildP2pDecoderArgs`,
  `buildP2pAudioDecoderArgs`):**
  - Spawns a dedicated video `ffmpeg` child (`stdio: ['pipe', 'pipe', 'pipe']`: `pipe:0` compressed `h264`/`hevc` video,
    `pipe:1` raw `YUV420p` stdout, `pipe:2` stderr tail) with `-fflags +genpts -flags low_delay -probesize 32768
-analyzeduration 0` (deliberately omitting `+nobuffer` so `avformat_find_stream_info` retains initial `32 KB` probed
    keyframe packets and never drops Frame `0`).
  - When `audio: true`, spawns a standalone lightweight `AAC` `ffmpeg` child (`-probesize 1024 -analyzeduration 0 -f aac
-i pipe:0 -ar <RATE> -ac 1 -f s16le pipe:1`) paired with the video child inside a `P2pDecoderPair` (`audioStdin` /
    `audioStdout`, wired before `attachDecoder()` drains pre-keyframe packets) so sparse `8-16 kbps` `HomeBase 3` `AAC`
    bursts can never stall the video muxer scheduler mid-clip (`RT-63`). Single-input `RTSP` pull decoders
    retain `-af asetpts=N/(SR*10)/TB` (`DEC_PCM_PTS_FILTER`) on `pipe:4`.
- **Keyframe Gate, In-Band Codec Switches & Clean EOF Tail Drain (`onVideo`, `flushDecoderInput`,
  `handleP2pDecoderExit`):**
  - Live `P2P` streams wait for an Annex-B keyframe parameter set (`isKeyPacket`: `HEVC` `VPS=32`/`SPS=33` or `H.264`
    `SPS=7` within the first `4 KB`) before spawning `ffmpeg` so the decoder never initializes on mid-GOP P-slices
    (backfill downloads spawn immediately on packet `0`).
  - If `videoEvent.metadata.videoCodec` switches mid-session (`H264` <-> `H265`), `onVideo()` stops and respawns the
    decoder (`initiator=camera-stream`); in-band resolution changes update `updateStreamFormat` without restarting.
  - On `'download finished'`, `flushDecoderInput()` closes the video `stdin` and audio `audioStdin` pipes
    (`markDecoderInputEnded`) so `ffmpeg` flushes trailing reorder-buffer frames to `pipe:1` before exiting. If
    `decoder.stdout` is still open or paused or standalone `AAC` `EOF` audio is still draining when video `'exit'` fires
    (`shouldDeferDecoderDetachOnExit`, `P2pDecoderPair.shouldWaitForAudioEof`), `handleP2pDecoderExit()` resumes
    `stdout` and waits for both outputs to close (with a `5s` audio flush cap) before detaching. Forced `stopDecoder()`
    calls signal both children with `SIGTERM` followed by a `2s` `SIGKILL` timer (`DECODER_SIGKILL_DELAY_MS`).
- **`HomeBase` & Direct `RTSP` Pull Decoder (`startRtspDecoder`, `buildRtspDecoderArgs`, `buildRtspVideoFilter`):**
  - Pulls TCP `RTSP` (`-rtsp_transport tcp -timeout 5000000` on `HomeBase` `RTSP`, or `-timeout 15000000` on direct
    `rtsp_url` cameras to tolerate Wi-Fi TCP retransmissions, with `-probesize 131072 -analyzeduration 100000`), URL
    fragments stripped (`stripRtspUrlFragment`), and optional audio mapping (`0:a:0?`).
  - Prepends a non-duplicating Bresenham VFR `select` filter (`buildRtspVideoFilter`) ahead of Lanczos scaling/padding
    (`buildScaleFilter`, `0x1c1c1c` pillarbox/letterbox bars when `preserve_aspect_ratio: true`) so `20/25/30 fps`
    cameras are decimated to `<= LIVE_FPS` before rawvideo output, `<= LIVE_FPS` feeds (such as `10 fps` IR night
    vision) pass through untouched with zero Frame `0` lookahead delay, and backward `PTS` shifts (`lt(t,ld(2)-0.004)`,
    such as `RTCP` Sender Report resyncs) immediately reset the target timestamp (`RT-64`).
  - Retries exited `RTSP` handshakes every `750ms` (`RTSP_RETRY_DELAY_MS`, or exponential backoff up to `15s` on spawn
    errors) and notifies `rtspDropCallback` immediately when an established or direct `RTSP` stream drops.

## Zero-Allocation Hot-Path Buffers & Snapshot Persistence

- **`StatusCard` & Overlay Scratch Rings (`src/domain/status-card.js`, `src/overlay/yuv-canvas.js`):** `StatusCard`
  pre-allocates `asleep` (`1.38 MB` `FRAME` `YUV420p` at `1280x720`) at construction, lazy-allocates `waking`, `busy`,
  and the 2-slot `liveOverlayBufs` ring on first use, and mutates them in place on card redraws; `yuv-canvas.js` reuses
  module-level `blurScratch`, `regionScratch`, and `bgCanvasScratch` planes.
- **Decoder & Playback Frame Pools (`src/domain/camera/frame-pipeline.js`, `backfill-state.js`):**
  `attachDecoderStreams()` chunks `pipe:1` reads into one reusable `1.38 MB` `decoderReadBuf` per camera inside
  `FramePipeline`; live frames alternate across a 2-slot `liveFrameRing`, Wi-Fi/TCP decode bursts queue up to `30`
  frames in `liveFrames`, and `.zxvideo` downloads (up to `120s` / `MAX_DOWNLOAD_BUFFER_SECS`) recycle buffers through a
  bounded `downloadFramePool` (capped at `32` reusable buffers) so steady-state streaming performs zero `1.38 MB` heap
  allocations.
- **O(1) PCM `AudioQueue` (`src/domain/camera/audio-queue.js`):** Caps queued PCM at `1s` for live streams (`120s`
  during backfill downloads), slices exact `AUDIO_CHUNK` subarrays from the head chunk without `Buffer.concat`, and
  copies into a single reusable `outBuf` only when a `64ms` tick straddles two chunks (returning `SILENCE` while muted
  before backfill Frame `0` or when underflowed).
- **Async Snapshot Cache (`src/overlay/snapshot-cache.js`, `FfmpegArgsBuilder`):** Decodes the newest timestamped `JPEG`
  file per camera (`<name>_snapshot_<YYYY-MM-DD_HH-MM-SS>.jpg`, or
  `<name>_<serial>_snapshot_<YYYY-MM-DD_HH-MM-SS>.jpg` when `name !== serial`, migrating pre-rename same-serial
  snapshots and legacy `last_*.jpg` files while pruning superseded snapshots) in parallel background `ffmpeg` processes
  (`withSingleFrameScaledYuvOutput`) at startup with kill timeouts, logs the restored snapshot timestamp and relative
  age at `INFO`, and persists clean un-overlayed `JPEG` snapshots (`withRawYuvInput` + `withSingleFrameJpegOutput`) on
  session stop via atomic temp-file renames (`TMPDIR` fallback if `BRIDGE_CACHE_DIR` is unwritable).
