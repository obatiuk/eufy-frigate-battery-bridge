# On-Demand Performance Suite (`PERFORMANCE.md`)

Read when: measuring or comparing hot-path heap/CPU allocations, visual frame digests, or real-`ffmpeg` `P2P` decode
latency (`make perf*`), or editing `test/performance/PT-01.perf.js..PT-28.perf.js`.
Related: [operations.md](operations.md), [media-pipeline.md](media-pipeline.md),
[status-card-and-hud.md](status-card-and-hud.md).

## 1. Commands & Report Workflow

The suite is report-only and never runs inside `make check`, `make test`, `deploy/Dockerfile`, or `CI`
(`test/performance/` uses `*.perf.js` filenames and is excluded by `.dockerignore`).

- **Measure Current Checkout:** `make perf` (runs `PT-01..PT-28` across `PERF_RUNS=3` sequential child processes and
  writes `<UTC-timestamp>-<sha>[-dirty]-<step>-<label>.json` plus an `INDEX.jsonl` entry into `PERF_REPORT_DIR`,
  default `.perf/reports/` preserved across `make clean`; accepts `PERF_FILTER=<substr>` and `PERF_LABEL=<name>`)
- **Compare Two Saved Reports:** `make perf-compare` (prints an aligned display-only diff of `PERF_BEFORE` and
  `PERF_AFTER`, defaulting to the latest two reports in `PERF_REPORT_DIR`, with `Noise` min-max spread `~` markers,
  `PT-16` visual `SHA-1` diffs, and a warning banner when host, Node.js, `ffmpeg`, `PERF_RUNS`, or sampler flags
  differ; accepts `PERF_FILTER=<substr>`)
- **Inspect Chronological Trend:** `make perf-trend` (groups `<PERF_REPORT_DIR>/INDEX.jsonl` by host fingerprint,
  harness, and schema into chronological tables comparing `Latest vs Previous`, `Latest vs Baseline`, and
  `Latest vs Best`; accepts `PERF_FILTER=<substr>`)

## 2. Sampler & Real-`ffmpeg` Methodology

1. **Sequential Zero-GC Child Sampler (`test/performance/harness/measure.js`):** Each `(scenario, run)` executes in a
   fresh `.venv/node/bin/node --expose-gc --min-semi-space-size=64 --max-semi-space-size=64` child with scrubbed
   `EUFY_WS_*` / `FRIGATE_*` / `GO2RTC_*` / `BRIDGE_*` / `HA_WEBHOOK_URL` variables and an offline `globalThis.fetch`
   stub. After warmup (`400` iterations, `100` for `hud`), the sampler runs `global.gc()` twice and records `heapUsed`
   delta, `hrtime` wall time, and `process.cpuUsage()` while counting V8 GCs via `PerformanceObserver`
   (`entryTypes: ['gc']`). If `gcs > 0`, iterations halve and retry up to `3` times; any remaining GC marks byte
   metrics as a lower bound (`>=...*`). Reported figures are medians across `PERF_RUNS` sequential runs.
2. **Real `ffmpeg` `P2P` Decode & `/proc` Footprint (`PT-26..PT-28`):** Generates a deterministic `12s` `1920x1080`
   `15 fps` `libx265` (`keyint=30`) + `16 kHz` mono `16k` `AAC` `ADTS` `lavfi` clip cached by `SHA-256` args hash in
   `.tmp/perf/media`, splits it into Annex-B `HEVC` access units and `ADTS` frames, and feeds the production
   `buildP2pDecoderArgs()` + `buildP2pAudioDecoderArgs()` two-process pair (`backfill`: `3x` video bursts every `200ms`
   with `AAC` clumped every `2s` like Eufy HomeBase 3; `live`: `1x` real-time over `4s`). `PT-28` samples co-resident
   `Pss` from `/proc/<pid>/smaps_rollup`, thread counts from `/proc/<pid>/status`, and CPU seconds from `/usr/bin/time`
   (falling back to `/proc/<pid>/stat`). When `ffmpeg` is absent, `PT-26..PT-28` report `skipped (ffmpeg not found)`
   and exit `0`.

## 3. Scenario Catalog (`PT-01` - `PT-28`, `1:1` `test/performance/PT-NN.perf.js`)

Every row maps `1:1` to `test/performance/PT-NN.perf.js` (`module.exports = {SCENARIO}`) and `SCENARIOS` in
`test/performance/run.js` (enforced by `make docs-check`).

| ID      | Group       | Scenario                                                     | Primary Metrics                                          |
| :------ | :---------- | :----------------------------------------------------------- | :------------------------------------------------------- |
| `PT-01` | `startup`   | Cold module load + retained heap                             | `loadMs`, `oldSpaceKB`, `codeSpaceKB`, `heapUsedKB`      |
| `PT-02` | `in-memory` | Live overlay (`minimal`)                                     | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-03` | `in-memory` | Live overlay (`glance`)                                      | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-04` | `in-memory` | Live overlay (`pebbles`)                                     | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-05` | `in-memory` | Live overlay (`hud`)                                         | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-06` | `in-memory` | Idle dynamic `hud` overlay                                   | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-07` | `in-memory` | Idle encoder tick `5 fps` (`minimal`)                        | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-08` | `in-memory` | Idle encoder tick `5 fps` (`glance`)                         | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-09` | `in-memory` | Idle encoder tick `5 fps` (`pebbles`)                        | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-10` | `in-memory` | Idle encoder tick `5 fps` (`hud`)                            | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-11` | `in-memory` | Status card repaint asleep/waking/busy (`minimal`)           | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-12` | `in-memory` | Status card repaint asleep/waking/busy (`glance`)            | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-13` | `in-memory` | Status card repaint asleep/waking/busy (`pebbles`)           | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-14` | `in-memory` | Status card repaint asleep/waking/busy (`hud`)               | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-15` | `in-memory` | HUD model build (`cam.buildDebugHud`)                        | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-16` | `digest`    | Rendered frame `SHA-1` visual digest per theme               | `SHA-1` hex (`minimal`, `glance`, `pebbles`, `hud`)      |
| `PT-17` | `in-memory` | Decoded live `P2P` frame ingest                              | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-18` | `in-memory` | Backfill frame buffering + paced playback                    | `bytesPerIter`, `poolSize`, `usPerIter`                  |
| `PT-19` | `in-memory` | Inbound WS video event (`220 KB` keyframe / `12 KB` P-frame) | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-20` | `in-memory` | `/api/status` + `/api/config` (`6` cams, fresh)              | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-21` | `in-memory` | `/api/status` + `/api/config` (`6` cams, post-wake)          | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-22` | `in-memory` | Partial `property changed` (`wifiRssi`)                      | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-23` | `in-memory` | `pollViewers` (`6` cams, `2` recorders each)                 | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-24` | `in-memory` | Idle `runHousekeepingTick` (`6` cams, `500ms`)               | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-25` | `in-memory` | `100ms` audio tick (`AudioQueue` append + consume)           | `bytesPerIter`, `usPerIter`, `cpuUsPerIter`              |
| `PT-26` | `media`     | Real `ffmpeg` backfill-paced `P2P` decode                    | `firstFrameMs`, `maxGapMs`, `framesBeforeEof`            |
| `PT-27` | `media`     | Real `ffmpeg` live-paced `P2P` decode                        | `firstFrameMs`, `maxGapMs`, `p99GapMs`, `pcmBytes`       |
| `PT-28` | `media`     | Real `ffmpeg` resource footprint                             | `peakPssMB`, `peakThreads`, `peakVideoThreads`, `cpuSec` |
