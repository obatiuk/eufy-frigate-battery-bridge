# `RT-65`: Backfill Full-Range BT.709 Clipping, Mux Clumping & Source FPS Drift

- **Scope:** `ffmpeg-args.js`, `decoder.js`, `encoder.js`, `snapshot-cache.js`, `yuv-canvas.js`, `frame-pipeline.js`,
  `backfill-state.js`, `camera.js`, `frigate-client.js`, `backfill-queue.js` - `AT-02`, `AT-16`, `AT-18`
- **Cause:** HomeBase 3 `.zxvideo` backfill clips (especially `2048x1536` `4:3` `2K` and dual-camera doorbells) looked
  harsh, color-shifted, and choppy in Frigate compared to the native Eufy mobile app even though `device.start_download`
  transfers the exact same `.zxvideo` recording:
  1. Eufy cameras encode `H.265`/`H.264` in full-range `yuvj420p` (`pc` `0..255`, `bt709`), and cached `.jpg` snapshots
     are also full-range `yuvj420p`. `buildScaleFilter` and `withSingleFrameScaledYuvOutput` ran Lanczos `scale=W:H`
     without normalizing range or color matrix, leaving `0..255` `bt709` bytes inside unmarked `rawvideo` pipes that
     downstream encoders and players expanded a second time (`16..235 -> 0..255`), crushing shadows `< 16`, clipping
     highlights `> 235`, shifting red/skin tones (`RGB PSNR ~24.4 dB`), and re-clipping snapshots on every restart.
  2. `buildEncoderArgs` passed `-max_interleave_delta 0`, which in FFmpeg `libavformat/mux.c` means unlimited interleave
     wait rather than zero wait, holding `2` video frames (`128ms`) for `64ms` `pipe:3` `AAC` packets and clumping video
     `RTP` packets at `[0, 128] ms` intervals; meanwhile `handleEncoderStdinDrain` scheduled `setTimeout` on the `62ms`
     lead gate (`Date.now()` off-by-`1ms` early wakeups dropped ticks for `67ms`) and `55ms` pipe drains blocked
     `videoTickerTimer` without backfill catch-up, stretching `15 fps` clips to `~13.8 fps`.
  3. `onVideo` ignored `metadata.videoFPS`, playing `10 fps` IR night-vision doorbell clips at `15 fps` (`1.5x`
     fast-forward) and `20/25/30 fps` clips at `15 fps` (`0.75x-0.50x` slow motion with multi-second audio desync).
  4. Software and hardware `VBV` rate caps (`3500k`) were hardcoded to `1280x720`, starving higher-resolution canvases.
- **Fix:** Normalized `buildScaleFilter` (prepending
  `colorspace=all=bt709:iall=bt709:fast=1:enable='gte(w\,1280)+gte(h\,720)'` so untagged `>= 720p` streams skip
  erroneous `bt601 -> bt709` `swscale` RGB conversions while explicit SD streams convert cleanly), paired
  `withSingleFrameJpegOutput` and `withSingleFrameScaledYuvOutput` symmetrically in planar `YUV` (`BT.709` `tv` <->
  `JFIF` `BT.601` `pc` via `colorspace=...:dither=none`, scaling non-canvas JPEGs with
  `lanczos+accurate_rnd+full_chroma_int:in_range=pc:out_range=pc` so `FFmpeg 8` `swscale` intermediate-`RGB` rounding
  never drifts `.jpg` chroma across reloads),
  updated `yuv-canvas.js` `StatusCard`/`hud` RGB->YUV coefficients to limited-range `BT.709` matching `withH264Codec`
  `-color_range tv -colorspace bt709 -color_primaries bt709 -color_trc bt709` (`RGB PSNR > 32.8 dB`), scaled `VBV`
  `-maxrate`/`-bufsize` proportionally with canvas pixel area above `1280x720`, changed `-max_interleave_delta` to `1`
  (`1 us` immediate video flush), gated post-`drain` `frameNew` wakeups on minimum `rawvideo` write spacing while
  anchoring backfill advancement to cumulative `1000 / clipFps` wallclock deadlines, and queued per-frame
  `metadata.videoFPS` runs in `BackfillState` (re-anchoring mid-clip FPS shifts, pacing `< LIVE_FPS` night-vision
  clips natively with matching Frigate event durations/logs, and decimating `> LIVE_FPS` clips to `LIVE_FPS`).
