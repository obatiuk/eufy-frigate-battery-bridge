# `RT-89`: Eufy SDK Live Video & Audio Connect Timeout

- **Scope:** `src/adapters/eufy/eufy-sdk/sdk-media.js`, `AT-05`, `AT-08`
- **Cause:** `openSdkVideoStream()` and `openSdkAudioStream()` delegated directly to `openSdkByteStream()` without
  setting `connectTimeoutMs`, inheriting `SDK_HTTP_TIMEOUT_MS` (`5000ms`). With `STREAM_INSTANT_START=0` on
  `ha-eufy-sdk-bridge`, both `/stream/<sn>` and `/audio/<sn>` hold HTTP `200` headers until the camera's first live
  chunk arrives, so sleeping-camera wakes around `5.6s` aborted with a timeout before streaming started.
- **Fix:** Exported `SDK_LIVE_CONNECT_TIMEOUT_MS = 20000` in `sdk-media.js` and defaulted `options.connectTimeoutMs`
  to it in both `openSdkVideoStream()` and `openSdkAudioStream()`, leaving `openSdkByteStream()` at `5000ms` for fast
  metadata calls and `openSdkRecordingDownload()` at `30000ms` for buffered MP4 downloads.
