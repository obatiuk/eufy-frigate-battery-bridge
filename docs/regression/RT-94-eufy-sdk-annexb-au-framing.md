# `RT-94`: Eufy SDK Annex-B Access-Unit Framing

- **Scope:** `src/adapters/eufy/eufy-sdk/sdk-media.js`, `src/adapters/eufy/eufy-sdk/sdk-mp4-demux.js`, `AT-16`
- **Cause:** `demuxMp4ToElementaryStreams()` forwarded raw FFmpeg `stdout` pipe chunks to `onVideoChunk` instead of
  individual compressed video access units. Because `markP2pVideoPacketReceived()` increments `videoPackets` once per
  delivered chunk, backfill transfer logs undercounted frames (`21` chunks for `120` decoded frames) and reported
  severely underestimated `estClipDuration` values (`1.4s` for an `8.0s` clip).
- **Fix:** Added streaming `AnnexBAccessUnitFramer` in `sdk-mp4-demux.js` supporting 3-byte and 4-byte start codes,
  H.264/HEVC parameter-set grouping (`VPS`/`SPS`/`PPS`/`SEI`/`AUD`), multi-slice picture boundaries
  (`first_mb_in_slice === 0` / `first_slice_segment_in_pic_flag === 1`), and EOF flush on `stdout` close so each
  callback delivers one complete access unit.
