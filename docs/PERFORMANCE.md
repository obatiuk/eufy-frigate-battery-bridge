# On-Demand Performance Suite (`PERFORMANCE.md`)

Read when: measuring or comparing hot-path heap/CPU allocations, visual frame digests, or real-`ffmpeg` `P2P`/`RTSP`
decode and encoder pacing (`make perf*`), or editing `test/performance/PT-01.perf.js..PT-32.perf.js`.
Related: [operations.md](operations.md), [media-pipeline.md](media-pipeline.md),
[status-card-and-hud.md](status-card-and-hud.md).

## 1. Commands & Report Workflow

Report-only (`*.perf.js`, excluded by `.dockerignore`); never runs inside `make check`, `make test`, or `CI`.

- **Measure Checkout:** `make perf` (runs `PT-01..PT-32` across `PERF_RUNS=3` child processes, writing
  `<UTC-ts>-<sha>[-dirty]-<step>-<label>.json` + `INDEX.jsonl` under `PERF_REPORT_DIR`, default `.perf/reports/`;
  accepts `PERF_FILTER=<a|b>` and `PERF_LABEL=<name>`)
- **Compare Two Reports:** `make perf-compare` (aligned diff of `PERF_BEFORE` and `PERF_AFTER` or latest two reports,
  with `Noise` min-max spread `~` markers, `PT-16` `SHA-1` diffs, and environment mismatch warnings; accepts
  `PERF_FILTER=<a|b>`)
- **Inspect Trend:** `make perf-trend` (groups `INDEX.jsonl` by host fingerprint, harness, and schema into chronological
  tables with `Latest vs Previous`, `Latest vs Baseline`, and `Latest vs Best`; accepts `PERF_FILTER=<a|b>`)

## 2. Sampler & Real-`ffmpeg` Methodology

1. **Zero-GC Child Sampler (`helpers/measure.js`):** Each `(scenario, run)` executes in an isolated
   `node --expose-gc --min-semi-space-size=64 --max-semi-space-size=64` child with scrubbed upstream env vars and an
   offline `fetch` stub. After warmup (`400` iters, `100` for `hud`), it runs `global.gc()` twice and records
   `heapUsed`, `hrtime`, and `cpuUsage()` while counting V8 GCs (`>=...*` lower bound if GCs persist after `3` halving
   retries). Figures are medians across `PERF_RUNS`.
2. **Real `ffmpeg` `P2P` Decode & `/proc` Footprint (`PT-26..PT-28`):** Caches a `12s` `1920x1080` `15 fps` `libx265` +
   `16 kHz` `AAC` `ADTS` `lavfi` clip in `.tmp/perf/media` and feeds `buildP2pDecoderArgs()` +
   `buildP2pAudioDecoderArgs()` (`backfill`: `3x` bursts/`200ms` + `2s` `AAC` clumps; `live`: `1x` over `4s`). `PT-28`
   samples `/proc` `Pss`, thread counts, and `/usr/bin/time` CPU seconds.
3. **Real `ffmpeg` Loopback `RTSP` Decode & Encoder Pacing (`PT-30..PT-32`):** `PT-30` serves cached `1280x720` `15 fps`
   `H.264` + `16 kHz` `AAC` over `127.0.0.1` `TCP` `RTSP` into `buildRtspDecoderArgs()` across startup probe, a Wi-Fi
   `TCP` stall/burst, and a sub-`2s` backward `RTP` timestamp resync. `PT-31` publishes `buildEncoderArgs()` to a
   `127.0.0.1` `RTSP` `RECORD` sink across steady `15 fps` frames + `64ms` `PCM` ticks and a `540ms` pause, while
   `PT-32` streams a `6x` burst-transferred HomeBase `HEVC` + `16 kHz` `AAC` backfill clip end-to-end into the loopback
   `RTSP` sink to measure mux clumping, `90 kHz` `RTP` step jitter, and wallclock `effectiveFps`. Missing `ffmpeg`
   reports `skipped (ffmpeg not found)` and exits `0`.

## 3. Scenario Catalog (`PT-01` - `PT-32`, `1:1` `test/performance/PT-NN.perf.js`)

Every row maps `1:1` to `test/performance/PT-NN.perf.js` (`module.exports = {SCENARIO}`) and `SCENARIOS` in
`test/performance/run.js` (enforced by `make docs-check`).

| ID      | Group       | Scenario                                                     | Primary Metrics                                    |
| :------ | :---------- | :----------------------------------------------------------- | :------------------------------------------------- |
| `PT-01` | `startup`   | Cold module load + retained heap                             | `loadMs`, `oldSpaceKB`, `heapUsedKB`               |
| `PT-02` | `in-memory` | Live overlay (`minimal`)                                     | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-03` | `in-memory` | Live overlay (`glance`)                                      | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-04` | `in-memory` | Live overlay (`pebbles`)                                     | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-05` | `in-memory` | Live overlay (`hud`)                                         | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-06` | `in-memory` | Idle dynamic `hud` overlay                                   | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-07` | `in-memory` | Idle encoder tick `5 fps` (`minimal`)                        | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-08` | `in-memory` | Idle encoder tick `5 fps` (`glance`)                         | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-09` | `in-memory` | Idle encoder tick `5 fps` (`pebbles`)                        | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-10` | `in-memory` | Idle encoder tick `5 fps` (`hud`)                            | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-11` | `in-memory` | Status card repaint asleep/waking/busy (`minimal`)           | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-12` | `in-memory` | Status card repaint asleep/waking/busy (`glance`)            | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-13` | `in-memory` | Status card repaint asleep/waking/busy (`pebbles`)           | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-14` | `in-memory` | Status card repaint asleep/waking/busy (`hud`)               | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-15` | `in-memory` | HUD model build (`cam.buildDebugHud`)                        | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-16` | `digest`    | Rendered frame `SHA-1` visual digest per theme               | `SHA-1` hex (`minimal`..`hud`, `none`)             |
| `PT-17` | `in-memory` | Decoded live `P2P` frame ingest                              | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-18` | `in-memory` | Backfill frame buffering + paced playback                    | `bytesPerIter`, `poolSize`, `usPerIter`            |
| `PT-19` | `in-memory` | Inbound WS video event (`220 KB` keyframe / `12 KB` P-frame) | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-20` | `in-memory` | `/api/status` + `/api/config` (`6` cams, fresh)              | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-21` | `in-memory` | `/api/status` + `/api/config` (`6` cams, post-wake)          | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-22` | `in-memory` | Partial `property changed` (`wifiRssi`)                      | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-23` | `in-memory` | `pollViewers` (`6` cams, `2` recorders each)                 | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-24` | `in-memory` | Idle `runHousekeepingTick` (`6` cams, `500ms`)               | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-25` | `in-memory` | `64ms` audio tick (`AudioQueue` append + consume)            | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`        |
| `PT-26` | `media`     | Real `ffmpeg` backfill-paced `P2P` decode                    | `firstFrameMs`, `maxGapMs`, `framesOut`            |
| `PT-27` | `media`     | Real `ffmpeg` live-paced `P2P` decode                        | `firstFrameMs`, `maxGapMs`, `p99GapMs`             |
| `PT-28` | `media`     | Real `ffmpeg` resource footprint                             | `peakPssMB`, `peakThreads`, `cpuSec`               |
| `PT-29` | `in-memory` | Live `RTSP` burst buffering + ticker drain                   | `standingQueueFrames`, `droppedFramesPerBurst`     |
| `PT-30` | `media`     | Real `ffmpeg` live `RTSP` pull decode + burst/resync         | `burstDroppedFrames`, `filterDroppedFrames`        |
| `PT-31` | `media`     | Real `ffmpeg` persistent `RTSP` encoder pacing + mux jitter  | `rtpStepJitterMs`, `clumpedFrames`, `maxGapMs`     |
| `PT-32` | `media`     | Real `ffmpeg` HomeBase backfill decode + `RTSP` mux pacing   | `rtpStepJitterMs`, `clumpedFrames`, `effectiveFps` |
