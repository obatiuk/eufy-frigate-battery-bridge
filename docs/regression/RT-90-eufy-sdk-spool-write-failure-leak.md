# `RT-90`: Eufy SDK Spool Write Failure Leak

- **Scope:** `src/adapters/eufy/eufy-sdk/sdk-mp4-demux.js`, `src/adapters/eufy/eufy-sdk/sdk-media.js`, `AT-16`
- **Cause:** When `spool.write(chunk)` rejected (for example exceeding `128 MiB` `MAX_RECORDING_BYTES` or hitting
  `ENOSPC`), `startDemuxedSdkRecordingDownload()` called `cancelHttp()`, which set `state.cancelled = true` inside
  `openSdkByteStream()` and suppressed `onComplete`/`onError` without setting local `cancelled = true` or calling
  `cleanupAndSettle()`. Without an external `cancel()`, the temp spool directory, write-stream FD, active-download
  slot, and `done` promise leaked indefinitely. In addition, `pumpStreamBody()` did not await promise-returning
  `onChunk` callbacks and `demuxMp4ToElementaryStreams()` had no wall-clock timeout on hung `ffmpeg` children.
- **Fix:** Added `failSpool()` in `startDemuxedSdkRecordingDownload()` to record `spoolError`, notify `onError` once,
  cancel HTTP, and run idempotent `cleanupAndSettle()`, including when a write fails before `openSdkRecordingDownload()`
  returns. Updated `pumpStreamBody()` to await thenable `onChunk` return values for backpressure, and added
  `DEFAULT_DEMUX_TIMEOUT_MS` (`120000ms`) with `terminateChildWithEscalation()` to `demuxMp4ToElementaryStreams()`.
