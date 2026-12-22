# `RT-85`: Bounded Graceful Shutdown Reaping for FFmpeg Children

- **Scope:** `src/domain/camera/frame-pipeline.js`, `src/media/decoder.js`, `src/app.js`, `AT-08`, `AT-18`
- **Cause:** `stopEncoderProcess()` and `stopDecoder()` sent `SIGTERM` fire-and-forget and returned `void`, so
  `shutdownBridge()` called `process.exit(exitCode)` as soon as RPC, snapshot, mask, and ONNX drain promises settled
  without waiting for live FFmpeg encoder or decoder children to exit.
- **Fix:**
  1. Updated `FramePipeline.stopEncoderProcess()` to preserve synchronous `SIGTERM` plus the `2s` `.unref()` `SIGKILL`
     escalation while returning a coalesced `Promise<void>` that resolves immediately when absent/unspawned/exited, on
     child `exit`/`close`, or after a `200ms` post-`SIGKILL` reap grace.
  2. Updated `stopDecoderChild()`, `P2pDecoderPair.stopAudio()`/`stop()`, and `stopDecoder()` identically, tracking
     in-flight decoder stop promises per camera so follow-up calls (including `shutdownBridge()` after `stop()`) await
     all active and still-draining P2P video/audio and RTSP decoder children.
  3. Collected encoder and decoder stop promises in `shutdownBridge()` inside the existing `5s` `SHUTDOWN_MAX_DRAIN_MS`
     `Promise.allSettled([...])` before calling `process.exit(exitCode)`.
