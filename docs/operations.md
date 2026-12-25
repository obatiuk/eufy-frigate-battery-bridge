# Operations: commands and diagnostic scripts

Read when: you need a build, test, performance benchmark, publish, health check, or signal-driven diagnostic command.

## Key Commands

- **List Available Make Targets:** `make` or `make help`
- **Bootstrap Hermetic Local Environment:** `make env` (automatically downloads a project-local Node.js runtime into
  `.venv/node` and installs `package.json` dependencies into `.venv/node_modules` with isolated `HOME=.venv/home`,
  `NPM_CONFIG_CACHE=.venv/npm-cache`, and `NPM_CONFIG_USERCONFIG=.venv/npmrc` - never touching global `$HOME` caches or
  settings)
- **Check for Unused / Unreachable Code & Static Types:** `make deadcode` (runs
  `.venv/node_modules/.bin/tsc --project scripts/tsconfig.json` with `noUnusedLocals`, `noUnusedParameters`, and
  `allowUnreachableCode: false`, plus `.venv/node_modules/.bin/knip` for unused files, exports, and dependencies)
- **Run Syntax Check & Test Suites:** `make test` (auto-creates `.venv` if missing, checks JavaScript syntax across
  `src/`, `scripts/`, `test/performance/`, and `test/**/*.test.js` via `.venv/node/bin/node --check`, and runs the unit,
  integration, acceptance, and regression suites with `--test-reporter=./scripts/test-reporter.js`; the reporter fails
  the run on any skipped, todo, or empty test run)
- **Run Unit Tests Only:** `make test-unit` (runs pure in-memory `1:1` `src/` unit tests in `test/unit/**/*.test.js`
  with `0` subprocesses or sockets and no ID prefix; reload env-bound `src/` modules or inject temporary module stubs
  via `test/helpers/fresh-modules.js`)
- **Run Integration Tests Only:** `make test-integration` (runs the `1:1` `IT-01..IT-07` real `ffmpeg` pipe and
  loopback `127.0.0.1:0` `HTTP` / startup boundary suite in `test/integration/IT-NN.test.js`; see
  [`docs/INTEGRATION.md`](INTEGRATION.md))
- **Run Acceptance Tests Only:** `make test-acceptance` (runs the locked `1:1` `AT-01..AT-20` acceptance suite in
  `test/acceptance/AT-NN.test.js`; see [`docs/ACCEPTANCE.md`](ACCEPTANCE.md))
- **Run Regression Tests Only:** `make test-regression` (runs the `1:1` `RT-01..RT-96` `it('RT-NN: ...')` suite in
  `test/regression/RT-NN-slug.test.js`; see [`docs/REGRESSION.md`](REGRESSION.md))
- **Run Full Quality Gate:** `make check` (runs `deadcode`, `lint`, `docs-check`, `layers-check`, and `test`)
- **Run On-Demand Performance Benchmarks:** `make perf`, `make perf-compare`, and `make perf-trend` (report-only
  `PT-01..PT-36` benchmark suite in `test/performance/`, excluded from `make check`, `make docker-build`, and `CI`; see
  [`docs/PERFORMANCE.md`](PERFORMANCE.md))
- **Inspect, Extract, or Replay Flight Recorder Traces:** `make trace-inspect TRACE=<path-or-dir>`,
  `make trace-extract TRACE=<path-or-dir> [OUT=.tmp/replay.json]`, and
  `make trace-replay TRACE=<fixture-or-ebtr> [PERF_TRACE_SESSION=<id>]` (offline `.ebtr` `5`-clock / `H1..H6` analyzer,
  Zero-PII replay bundle extraction across current and archived `run-YYYY-MM-DD_HH-MM-SS/` folders, and `PT-34` `lavfi`
  trace-envelope replay)
- **Build Image Locally:** `make docker-build` (runs `make check` and executes `node --test` with
  `scripts/test-reporter.js` across `unit`, `integration`, `acceptance`, and `regression` inside the
  `node:22-alpine3.23` builder stage before building the minimal `alpine:3.23` Node 22 runtime image, which
  sets a default `NODE_OPTIONS="--max-old-space-size=128"` V8 heap ceiling overridable at container runtime)
- **Publish Locally:** `make publish` (builds and tags `localhost/eufy-frigate-battery-bridge:latest`; skips remote push
  when `REGISTRY` is empty)
- **Publish Dev Image (`:dev`):**
  `make publish REGISTRY=ghcr.io/obatiuk BUILD_VERSION=dev PUBLISH_TAG=dev` (builds and pushes only `:dev` on
  `main`/`master` branch pushes without moving `:latest`)
- **Publish Release Image (`:vX.Y.Z` + `:latest`):**
  Update `package.json` and `package-lock.json` to `X.Y.Z` before creating tag `vX.Y.Z`, then run
  `make publish REGISTRY=ghcr.io/obatiuk` (when `BUILD_VERSION` starts with `v`, pushes both `:$(BUILD_VERSION)` and
  `:$(PUBLISH_TAG)` with `--tls-verify=$(TLS_VERIFY)`, where `PUBLISH_TAG` defaults to `latest`)
- **Clean Images & Local Environment:** `make clean` (removes local build/publish container images, prunes cached build
  layers labeled with `org.opencontainers.image.source`, and deletes `.tmp/`, `.venv/`, and `node_modules/`)
- **Print Makefile Variables:** `make print-vars`
- **Check Bridge Readiness:**
  `podman exec eufy-frigate-battery-bridge wget -qO- http://127.0.0.1:8080/healthz` (`GET`/`HEAD /healthz` or `/health`;
  or `curl -s http://127.0.0.1:8080/healthz` if port `8080` is published to the host)
- **Check Full Bridge Runtime Status & Telemetry:**
  `podman exec eufy-frigate-battery-bridge wget -qO- http://127.0.0.1:8080/api/status` (`GET`/`HEAD /api/status`; or
  `curl -s http://127.0.0.1:8080/api/status` if port `8080` is published to the host)
- **Check Bridge Build Version, Commit & Runtime Config:**
  `podman exec eufy-frigate-battery-bridge wget -qO- http://127.0.0.1:8080/api/config` (`GET`/`HEAD /api/config`; or
  `curl -s http://127.0.0.1:8080/api/config` if port `8080` is published to the host)
- **Check Flight Recorder Summary:**
  `podman exec eufy-frigate-battery-bridge wget -qO- http://127.0.0.1:8080/api/trace/summary`
  (`GET`/`HEAD /api/trace/summary`; returns `{ok: true, enabled: false}` when `BRIDGE_TRACE_DIR` is unset, or segment,
  written/dropped record, rotation, `window_active`, `anomalies`, and latched `active_error` counters when enabled)
- **Inspect or Probe Dynamic Privacy Masks:** `http://127.0.0.1:8080/ui/masks` (read-only browser box/polygon picker)
  and `GET /api/masks`, `POST /api/masks/:camera/probe`, `POST /api/masks/:camera/debug` (see
  [`docs/privacy-masks.md`](privacy-masks.md))
- **Trigger External Camera Pre-Wake:**
  `curl -s -X POST http://127.0.0.1:8080/api/wake/all -H "Content-Type: application/json" -d '{"reason":"test","duration":30}'`
  (add `-H "Authorization: Bearer <token>"` on `/api/*` when `BRIDGE_HTTP_TOKEN` is set; also accepts `GET` query
  parameters `duration`, `reason`, `create_event` on `/api/wake` or `/api/wake/:cameras`; skips direct `rtsp_url`
  cameras with `status: "unsupported"` in `all`/mixed targets and returns `422` when targeted directly, failing
  atomically on unknown camera tokens, non-JSON `Content-Type` (`415`), malformed/`> 16 KB`/`> 5s` stalled bodies, or
  disconnected/offline targets)
- **Trigger Test Frigate Event:** `podman kill -s USR2 eufy-frigate-battery-bridge` (files a `"test"` event on the first
  non-direct Eufy camera without waking it, and sends an `HA_WEBHOOK_URL` notification if configured)
- **Trigger Test Backfill Download:** `podman kill -s USR1 eufy-frigate-battery-bridge` (picks the first non-`RTSP` Eufy
  camera, or last Eufy camera, queries recordings (`.zxvideo` on `eufy-ws`, `MP4` on `eufy-sdk`), and replays the latest
  clip at `live_fps` into Frigate)

<details>
<summary><strong>Diagnostic Script 1 (eufy-ws): Inspect Hardware Models, Serials & Firmware</strong></summary>

```shell
podman exec eufy-frigate-battery-bridge node -e '
  const WS = require("ws");
  const wsUrl = process.env.EUFY_WS_URL ||
    ("ws://" + (process.env.EUFY_WS_HOST || "eufy-security-ws") + ":" + (process.env.EUFY_WS_PORT || "3000"));
  const ws = new WS(wsUrl);
  let id = 0;
  let remaining = 0;
  const send = (cmd) => ws.send(JSON.stringify({ messageId: String(++id), ...cmd }));
  const unwrap = (v) => (v && typeof v === "object" && "value" in v ? v.value : v);

  ws.on("message", (raw) => {
    const m = JSON.parse(raw);
    if (m.type === "version") {
      send({ command: "set_api_schema", schemaVersion: Math.min(m.maxSchemaVersion, 21) });
      send({ command: "start_listening" });
    } else if (m.messageId === "2") {
      const stations = m.result?.state?.stations || [];
      const devices = m.result?.state?.devices || [];
      remaining = stations.length + devices.length;
      for (const s of stations) send({ command: "station.get_properties", serialNumber: s.serialNumber || s });
      for (const d of devices) send({ command: "device.get_properties", serialNumber: d.serialNumber || d });
      if (!remaining) process.exit(0);
      setTimeout(() => process.exit(0), 3000);
    } else if (m.type === "result" && m.result?.properties) {
      const p = m.result.properties;
      console.log(
        unwrap(p.name) +
          " | model=" + unwrap(p.model) +
          " | serial=" + unwrap(p.serialNumber) +
          " | fw=" + unwrap(p.softwareVersion) +
          " | hw=" + unwrap(p.hardwareVersion)
      );
      if (--remaining <= 0) process.exit(0);
    }
  });
'
```

</details>

<details>
<summary><strong>Diagnostic Script 2 (eufy-ws): Inspect Power Manager, RTSP & Telemetry State</strong></summary>

```shell
podman exec eufy-frigate-battery-bridge node -e '
  const fs = require("node:fs");
  const jsYaml = require("js-yaml");
  const WS = require("ws");
  const cfgPath = process.env.BRIDGE_CONFIG || "/config/config.yaml";
  const cfg = jsYaml.load(fs.readFileSync(cfgPath, "utf8"));
  const wsUrl = process.env.EUFY_WS_URL ||
    ("ws://" + (process.env.EUFY_WS_HOST || "eufy-security-ws") + ":" + (process.env.EUFY_WS_PORT || "3000"));
  const ws = new WS(wsUrl);
  const eufyCams = (cfg.cameras || []).filter((c) => !c.rtsp_url && c.serial);
  let id = 0;
  let remaining = eufyCams.length;
  const send = (cmd) => ws.send(JSON.stringify({ messageId: String(++id), ...cmd }));
  const unwrap = (v) => (v && typeof v === "object" && "value" in v ? v.value : v);

  ws.on("message", (raw) => {
    const m = JSON.parse(raw);
    if (m.type === "version") {
      send({ command: "set_api_schema", schemaVersion: Math.min(m.maxSchemaVersion, 21) });
      send({ command: "start_listening" });
    } else if (m.messageId === "2") {
      if (!remaining) process.exit(0);
      for (const c of eufyCams) send({ command: "device.get_properties", serialNumber: c.serial });
      setTimeout(() => process.exit(0), 3000);
    } else if (m.type === "result" && m.result?.properties) {
      const p = m.result.properties;
      console.log(
        unwrap(p.name) + " (" + unwrap(p.serialNumber) + "): " +
          "powerMode=" + unwrap(p.powerWorkingMode) + " (0=Battery, 1=Surveillance, 2=Custom, 3=Schedule)" +
          ", clipLen=" + unwrap(p.recordingClipLength) + "s" +
          ", endEarly=" + unwrap(p.recordingEndClipMotionStops) +
          ", retrigger=" + unwrap(p.recordingRetriggerInterval) + "s" +
          ", quality=" + unwrap(p.videoStreamingQuality ?? p.streamingQuality) +
          ", motionDet=" + unwrap(p.motionDetection) +
          ", rtsp=" + unwrap(p.rtspStream) + " (" + (unwrap(p.rtspStreamUrl) || "n/a") + ")" +
          ", light=" + unwrap(p.light) +
          ", state=" + unwrap(p.state) +
          ", bat=" + unwrap(p.battery ?? p.batteryLevel) + "% (chg=" + unwrap(p.chargingStatus) + ")" +
          ", wifi=" + unwrap(p.wifiSignalLevel) + " (" + unwrap(p.wifiRssi) + " dBm)" +
          ", temp=" + unwrap(p.batteryTemperature ?? p.temperature) + "C"
      );
      if (--remaining <= 0) process.exit(0);
    }
  });
'
```

</details>

<details>
<summary><strong>Diagnostic Script 3 (eufy-ws): Inspect Latest HomeBase 3 Clips</strong></summary>

```shell
podman exec eufy-frigate-battery-bridge node -e '
  const WS = require("ws");
  const wsUrl = process.env.EUFY_WS_URL ||
    ("ws://" + (process.env.EUFY_WS_HOST || "eufy-security-ws") + ":" + (process.env.EUFY_WS_PORT || "3000"));
  const ws = new WS(wsUrl);
  let id = 0;
  let remaining = 0;
  const connectIds = new Map();
  const send = (cmd) => {
    const messageId = String(++id);
    ws.send(JSON.stringify({ messageId, ...cmd }));
    return messageId;
  };

  ws.on("message", (raw) => {
    const m = JSON.parse(raw);
    if (m.type === "version") {
      send({ command: "set_api_schema", schemaVersion: Math.min(m.maxSchemaVersion, 21) });
      send({ command: "start_listening" });
    } else if (m.messageId === "2") {
      const stations = m.result?.state?.stations || [];
      remaining = stations.length;
      if (!remaining) process.exit(0);
      for (const s of stations) {
        const serialNumber = s.serialNumber || s;
        connectIds.set(send({ command: "station.connect", serialNumber }), serialNumber);
      }
      setTimeout(() => process.exit(0), 5000);
    } else if (m.type === "result" && connectIds.has(m.messageId)) {
      send({ command: "station.database_query_latest_info", serialNumber: connectIds.get(m.messageId) });
    } else if (m.type === "event" && m.event?.event === "database query latest") {
      console.log("Station " + m.event.serialNumber + " latest records:", JSON.stringify(m.event.data, null, 2));
      if (--remaining <= 0) process.exit(0);
    }
  });
'
```

</details>

<details>
<summary><strong>Diagnostic Script 4 (eufy-sdk): Inspect Health, Devices & Recordings</strong></summary>

```shell
podman exec eufy-frigate-battery-bridge node -e '
  const WS = require("ws");
  const wsUrl = process.env.EUFY_SDK_URL ||
    ("ws://" + (process.env.EUFY_SDK_HOST || "ha-eufy-sdk-bridge") + ":" + (process.env.EUFY_SDK_PORT || "3000") + "/ws");
  const httpBase = wsUrl.replace(/^ws/, "http").replace(/\/ws\/?$/, "");
  const ws = new WS(wsUrl);
  fetch(httpBase + "/healthz").then((r) => r.text()).then((t) => console.log("healthz:", t));
  ws.on("message", async (raw) => {
    const m = JSON.parse(raw);
    if (m.event === "hello") {
      console.log("hello:", { schemaVersion: m.schemaVersion, auth: m.auth?.state });
      ws.send(JSON.stringify({ id: "1", cmd: "devices.list" }));
    } else if (m.id === "1") {
      const devices = m.devices || [];
      for (const d of devices) {
        console.log(d.sn, "| caps=" + JSON.stringify(d.capabilities || []), "| state=" + JSON.stringify(d.state));
        if (d.sn) {
          const r = await fetch(httpBase + "/recordings/" + encodeURIComponent(d.sn));
          console.log("  recordings HTTP " + r.status + ":", (await r.text()).slice(0, 200));
        }
      }
      process.exit(0);
    }
  });
  setTimeout(() => process.exit(0), 5000);
'
```

</details>

## Runtime status diagnostics

Each camera entry in `GET /api/status` preserves existing `encoder.codec` and `encoder.hwaccel_fallback` fields and
exposes:

- **`encoder` health fields:** `vaapi_cqp_fallback` (`boolean`), `hwaccel_fallback_reason` (`string | null`),
  `go2rtc_producer_active` (`boolean | null`, `null` before the first `go2rtc` poll on the active encoder), and
  `go2rtc_stalled_secs` (`number`, tenths of a second when stalled, otherwise `0`).
- **`metrics` since-startup counters (reset on process restart):** `wakes_live`, `wakes_backfill`, `live_secs`,
  `backfill_secs`, `encoder_restarts`, and `rewakes` as non-negative integers. `live_secs` and `backfill_secs` include
  in-progress session time (including backfill tail draining) and are rounded down to whole seconds via `Math.floor`.

## Binary flight recorder and trace replay

Set `BRIDGE_TRACE_DIR` to enable the zero-allocation `.ebtr` binary flight recorder (`0` buffers, file descriptors, or
diagnostic hooks when unset):

- `BRIDGE_TRACE_DIR=/traces`: target directory inside the container for `trace-0.ebtr..trace-3.ebtr` and optional
  `trace-N.strings.jsonl` sidecars; headers record optional `eufyAdapter` (`eufy-ws`/`eufy-sdk`, omitted when unset).
  Availability-first I/O logs one `[WARN]`, latches `active_error` in `GET /api/trace/summary`, and keeps streaming on
  unwritable mounts or `ENOSPC`.
- `BRIDGE_TRACE_MODE=adaptive|full` (default `adaptive`): `adaptive` writes `1s` runtime/CPU rollups, HTTP/Undici/`GC`
  events, and a `64 KB` (`2,048`-record) pre-wake circular ring that flushes on camera wakes (`40s` window + `10s`
  post-session tail), viewer attaches, `stdin` backpressure, or `>= 50ms` stalls; `full` records every tick
  continuously.
- `BRIDGE_TRACE_MAX_MB=64` (`4..2048`, default `64`): total size cap across `4` rotating segments (`512` interned
  strings max per segment).
- `BRIDGE_TRACE_KEEP_RUNS=5` (`1..100`, default `5`): archives prior `trace-*.ebtr` and `trace-*.strings.jsonl` files
  into timestamped `run-YYYY-MM-DD_HH-MM-SS/` subfolders on bridge restart and prunes oldest run folders past the limit.
- `BRIDGE_TRACE_REDACT=default|strict` (default `default`): `default` retains configured camera names and sanitized
  `User-Agent`, Frigate `event_id`, and `FFmpeg` `stderr` strings locally (never serials, IPs, or URLs); `strict`
  suppresses all sidecar strings and anonymizes camera descriptors to `cam_0..cam_N`.

For rootless `Podman` Quadlets (`*.container`), mount a dedicated host directory with SELinux relabeling and user-ns
ownership mapping (`:Z,U`):

```ini
[Container]
Environment=BRIDGE_TRACE_DIR=/traces
Environment=BRIDGE_TRACE_MODE=adaptive
Environment=BRIDGE_TRACE_MAX_MB=64
Environment=BRIDGE_TRACE_KEEP_RUNS=5
Environment=BRIDGE_TRACE_REDACT=default
Volume=%h/.local/share/eufy-frigate-battery-bridge/traces:/traces:Z,U
```

Offline inspection, Zero-PII fixture extraction (including archived `run-YYYY-MM-DD_HH-MM-SS/` folders), and
deterministic `lavfi` replay (`PT-33` and `PT-34`, selecting a bundle session via `PERF_TRACE_SESSION`):

```shell
make trace-inspect TRACE=~/.local/share/eufy-frigate-battery-bridge/traces
make trace-extract TRACE=~/.local/share/eufy-frigate-battery-bridge/traces OUT=.tmp/replay.json
.venv/node/bin/node scripts/trace-tool.js inspect ~/.local/share/eufy-frigate-battery-bridge/traces --session 1 --json
make trace-replay TRACE=.tmp/replay.json PERF_TRACE_SESSION=1
```

## Quality gates and documentation tooling

- `make format`: `prettier --write` (`120` columns, single quotes, 2-space indent) across `src/`, `scripts/`, `test/`,
  `deploy/`, `package.json`, and all Markdown documentation.
- `make lint`: `eslint` across `src/`, `scripts/`, and `test/` (`max-len` 120 everywhere, plus `max-params` 3,
  `no-magic-numbers`, `complexity` 25, `no-use-before-define`, `sort-class-members` non-alphabetical member grouping,
  and `max-lines` 1,500 on `src/`, 2,300 on `src/domain/camera.js`) and `prettier --check` on code and JSON/YAML files.
  Existing structural violations are recorded in `scripts/eslint-suppressions.json`; only new ones fail.
- `make lint-prune`: remove suppressions that no longer occur after a cleanup. `make lint-baseline` re-records all
  current violations (use only when deliberately accepting them).
- `make docs-check`: size budgets (`AGENTS.md` 8 KB target / 16 KB hard limit, `docs/` 20 KB each, `INTEGRATION.md`
  4 KB, `PERFORMANCE.md` 8 KB, `README.md` 88 KB, `.agents/**/SKILL.md` 4 KB), relative links, ASCII hyphens, 120
  columns, PII redaction (`*.md` and `deploy/`), `1:1` parity across all four 2-character `*T-NN` catalogs
  (`ACCEPTANCE.md` / `AT-NN.md` / `test/acceptance/AT-NN.test.js` + literal-assertion check, `INTEGRATION.md` /
  `test/integration/IT-NN.test.js`, `PERFORMANCE.md` / `test/performance/PT-NN.perf.js` / `run.js`, and
  `REGRESSION.md` / `RT-NN-slug.md` / `test/regression/RT-NN-slug.test.js` - disjoint from 1-character `R-NN` / `F-NN`
  / `S-NN` brain, audit, and `Makefile` spine IDs), cross-file `*T-NN` token validation, zero-legacy `S-NN` /
  unprefixed `Regression` bans, and `prettier --check` tables.
- `make layers-check`: validate `src/` CommonJS and JSDoc dependency acyclicity, the nine-layer allowlist matrix,
  intra-layer slice orders, `eufy-ws`, `eufy-sdk`, `frigate` isolation, and `Camera` sub-model boundaries,
  `domain/` and `overlay/` I/O purity, `750` non-comment code-line ratchets, and `configure*Hooks`, module-level `let`,
  and stateful singleton ratchets outside
  `src/app/` via `scripts/check-layers.js`.
- `make format-docs`: `prettier --write` for `AGENTS.md`, `README.md`, `CHANGELOG.md`, `docs/`, and `.agents/`.
- `make commit-msg-check MSG=<file>`: validate a commit message (`<= 6` bullets, `<= 8` lines total, `<= 120` columns,
  no subject line, blank line + `Co-authored-by:` trailer, no Markdown escapes, no en/em-dashes, no home-directory
  paths).
- `make install-hooks`: install a `commit-msg` git hook that runs the same check.
