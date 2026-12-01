# `RT-63`: P2P Backfill Two-Pipe FFmpeg Audio/Video Mux Scheduler Stall

- **Scope:** `decoder.js`, `stream-session.js` - `AT-05`, `AT-06`, `AT-16`, `AT-18`
- **Cause:** Decoding `HomeBase 3` `P2P` video (`pipe:0`) and sparse `8-16 kbps` `ADTS` `AAC` audio (`pipe:3`) inside a
  single two-pipe `ffmpeg` process with `-af asetpts=N/(SR*10)/TB` shrank audio `PTS` `10x`, causing `ffmpeg`'s output
  mux scheduler to pause `pipe:1` rawvideo output for `~2-3.5s` around frame `20-33` until `'download finished'` closed
  `pipe:3`.
- **Fix:** Decoupled `P2P` `AAC` decoding into a standalone lightweight `ffmpeg` child (`buildP2pAudioDecoderArgs`,
  tracked in `audioDecoderByVideoDecoder` `WeakMap` and proxied onto `decoderProcess.stdio[3]` / `stdio[4]` before
  `attachDecoder` drains pre-keyframe packets), deferred detaching and stopping the audio child on backfill `EOF` until
  queued `AAC` packets and `PCM` `stdout` finish flushing (reaping immediately on `stopDecoder`, `error`, or unexpected
  exit), cleared `pendingAudioPackets` when no writable audio pipe is attached so `FLUSHING_EOF` never stalls, and
  installed `ffmpeg` in the Stage 1 `deploy/Dockerfile` builder and GitHub Actions workflow jobs so real-binary tests
  run during `CI` and container builds.
