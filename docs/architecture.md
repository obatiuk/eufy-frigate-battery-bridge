# Architecture

Read when: adding a module, moving code between layers, or touching a state machine.
Related: [stream-lifecycle.md](stream-lifecycle.md), [media-pipeline.md](media-pipeline.md),
[upstream-integrations.md](upstream-integrations.md), [config-modes.md](config-modes.md).

## Repository layout

```text
.
├── Makefile                                # Hermetic .venv Node.js toolchain, checks, tests & Podman build
├── package.json                            # Project metadata, dependencies, knip & prettier config
├── README.md                               # User setup guide, mode selector & configuration reference
├── AGENTS.md                               # Always-loaded rules, doc map & routing rules (< 8 KB)
├── CHANGELOG.md                            # Finished work, newest first
├── .github/workflows/release.yml           # CI checks, :dev on main/master, :v* + :latest on tags
├── .agents/skills/                         # Project skill bridge-change-workflow
├── docs/                                   # Topic docs & ACCEPTANCE/INTEGRATION/PERFORMANCE/REGRESSION catalogs
├── scripts/                                # check-docs, check-commit-msg, trace-tool, test-reporter & lint/ts
├── deploy/
│   ├── Dockerfile                          # Multi-stage node:22-alpine3.23 build -> alpine:3.23 runtime
│   ├── config.schema.json                  # JSON Schema (Draft-07) for IDE validation & autocompletion
│   ├── config.example.minimal.yaml         # Minimal configuration example
│   ├── config.example.full.yaml            # Full configuration example with all options
│   └── docker-compose.example.yml          # Example Docker Compose deployment
├── src/
│   ├── app.js                              # Application composition root, wiring & signal handlers
│   ├── logger.js                           # Structured Alloy/Loki logger & ICU-free local ISO timestamps
│   ├── trace.js                            # Zero-GC .ebtr binary flight recorder, adaptive ring & runtime probes
│   ├── trace/
│   │   └── storage.js                      # .ebtr header encoding, Zero-PII redaction, sidecars & run rotation
│   ├── config/
│   │   ├── index.js                        # Frozen startup cfg singleton & unified public configuration exports
│   │   ├── constants.js                    # Schema key sets, frozen enums, priority tiers, colors, bounds & clampNum
│   │   ├── camera-config.js                # CameraConfig value object, CameraCapabilities, identity & RTSP helpers
│   │   ├── env.js                          # Env endpoints, runtime vars, ${ENV_VAR} expansion & build metadata
│   │   ├── validation.js                   # Single-pass YAML schema validation & config file loader
│   │   ├── resolvers.js                    # Mode, timer, card, telemetry & Power Manager resolvers + ignored warnings
│   │   └── builder.js                      # Fluent BridgeConfigBuilder & resolveCameraConfig producing frozen configs
│   ├── domain/
│   │   ├── camera.js                       # Camera aggregate root composing StatusCard, Telemetry & sub-models
│   │   ├── camera/
│   │   │   ├── states.js                   # Session, Frigate event & decoder FSM enums and transition maps
│   │   │   ├── camera-summaries.js         # buildCameraConfigSummary, CameraStatusBuilder & pure projections
│   │   │   ├── debug-hud.js                # HudRowBuilder & DebugHudBuilder: 110-char diagnostic HUD rail & rows
│   │   │   ├── frame-pipeline.js           # FramePipeline: encoder process, FPS pacing & pre-allocated YUV pools
│   │   │   ├── idle-radio-guard.js         # IdleRadioGuard: post-sleep guard, idle RSSI drain & stuck spotlight
│   │   │   ├── frigate-activity.js         # FrigateActivityTracker: hold-extension & early-sleep poll evaluation
│   │   │   ├── viewer-set.js               # ViewerSet model: connected go2rtc consumers & who may wake the camera
│   │   │   ├── hardware-trigger-ledger.js  # HardwareTriggerLedger: active Eufy trigger events, expiry & duplicates
│   │   │   ├── frigate-event-filing.js     # FrigateEventFiling: queued/waiting/filed/cooldown Frigate event lifecycle
│   │   │   ├── audio-queue.js              # AudioQueue: bounded PCM FIFO feeding the encoder without per-tick allocations
│   │   │   ├── session-lifecycle.js        # SessionLifecycle: session state machine & post-session cooldown clock
│   │   │   ├── offline-state.js            # OfflineState: offline encoder pause flag & snapshot seed window timer
│   │   │   ├── wake-scheduler.js           # WakeRequest & WakeScheduler (cooldowns, triggers & wake scheduling)
│   │   │   ├── stream-session.js           # StreamSession & SessionAttempt: holds/caps, probes, watchdogs & decoder FSM
│   │   │   └── backfill-state.js           # BackfillState: pending/queued/active BackfillJobs, clip queues & playback counters
│   │   ├── status-card.js                  # StatusCard model & buildCardLayout (layout, theme flags & Frigate mask)
│   │   ├── station.js                      # Station & StationRegistry: P2P slot locks, wake/query pacing, recovery & summaries
│   │   ├── timers.js                       # ManagedTimer (.unref() lifecycle) & computeBackoffMs backoff helper
│   │   ├── telemetry.js                    # Telemetry model (sensor state, Eufy property parsing, low-battery rules)
│   │   ├── telemetry-visuals.js            # Pure resolvers: charging state, Wi-Fi tiers & 6-color status/battery/temp
│   │   ├── privacy-mask.js                 # PrivacyMaskTracker FSM, scene-change gate, matching & cache persistence
│   │   ├── privacy-mask-guards.js          # Monochrome IR detection, shape drift filters & hybrid arbitration
│   │   └── backfill-job.js                 # BackfillJob model (.zxvideo record parser & time-window matcher)
│   ├── overlay/
│   │   ├── yuv-canvas.js                   # Low-level YUV420p drawing, crystal/HUD surfaces & box blur
│   │   ├── ui-glyphs.js                    # Embedded Lucide contour icon sprites, clock hands & minimal primitives
│   │   ├── card-glyphs.js                  # Shared glyph slot painters (status, battery, Wi-Fi, thermometer, clock)
│   │   ├── card-renderer.js                # Card orchestration: asleep/waking/busy frames & live overlays
│   │   ├── privacy-painter.js              # Zero-alloc black/frost/pixelate covers & calibration debug overlays
│   │   ├── themes/                         # One layout-bound renderer per theme + layout-keyed registry (index.js)
│   │   └── snapshot-cache.js               # Persistent JPEG <-> YUV420p snapshot cache (/config/cache)
│   ├── media/
│   │   ├── ffmpeg-args.js                  # Fluent FFmpeg argument builder & stderr tail collector (enc/dec/snapshot)
│   │   ├── encoder.js                      # Persistent FFmpeg RTSP encoder, drain pipe & A/V tickers
│   │   └── decoder.js                      # Per-session P2P Annex-B & RTSP pull FFmpeg decoders
│   └── services/
│       ├── eufy-client.js                  # Public facade wiring & re-exporting src/services/eufy/*
│       ├── eufy/
│       │   ├── ws-transport.js             # EufyWsSession: WS connection, schema negotiation & JSON-RPC transport
│       │   ├── telemetry-sync.js           # Device property serialization, Power Manager sync, telemetry & face names
│       │   └── station-recovery.js         # HomeBase station P2P health, wedged-session recycle & RTSP URL recovery
│       ├── frigate-client.js               # Frigate HTTP client (external events, snapshots, idle checks) + re-exports
│       ├── frigate-masks.js                # Frigate auto-mask sync (PUT /api/config/set) & Frigate API health
│       ├── go2rtc-viewers.js               # go2rtc bulk stream poll, viewer wake classification & go2rtc API health
│       ├── upstream-health.js              # UpstreamHealthTracker, EpisodeLogGate, HTTP timeouts & error snippets
│       ├── service-versions.js             # Soft startup API version validation for Frigate, go2rtc & eufy-security-ws
│       ├── api-payloads.js                 # buildConfigPayload & buildStatusPayload for /api/config & /api/status
│       ├── ha-notifier.js                  # Home Assistant webhook notification client
│       ├── http-server.js                  # HTTP server (/api/wake, /api/config, /api/status, /api/masks, /ui/masks)
│       ├── mask-detector/                  # Layer 1 static, Sobel edge-shift & lazy-forked ONNX worker locators
│       ├── mask-ui.js                      # Static allowlisted responder for /ui/masks* (index.html, styles.css, app.js)
│       ├── mask-ui/                        # Zero-dep read-only HTML5 canvas box/polygon picker static assets
│       ├── wake-request.js                 # /api/wake parsing, target selection, JSON body reading & dispatch
│       ├── http-responses.js               # Shared JSON response helpers, HTTP status codes & error codes
│       ├── stream-orchestrator.js          # Public facade wiring & re-exporting src/services/orchestrator/*
│       └── orchestrator/
│           ├── context.js                  # OrchestratorContext: cameras, serial map, arbitrator & housekeeping state
│           ├── wake.js                     # /api/wake, trigger, HomeBase RTSP/P2P start & serialized stop teardown
│           ├── arbitration.js              # Per-station P2P slot arbitration, preemption & parallel RTSP wake
│           ├── backfill-queue.js           # HomeBase local DB queries, serialized backfill drain & download finish
│           ├── event-router.js             # Frozen Eufy device event dispatch table, stream adoption & RTSP re-wake
│           └── housekeeping.js             # 500ms tick: early sleep, Frigate hold extension, probes & watchdogs
└── test/
    ├── helpers/                            # Shared helpers: async, media-mocks, service-mocks & test-env
    ├── unit/                               # 1:1 src/ unit suite (0 subprocesses/sockets) & helpers/
    │   ├── helpers/                        # Unit-only fixtures & card-frames golden digest helpers
    │   ├── logger.test.js                  # Logger & timestamp tests
    │   ├── trace.test.js                   # .ebtr recorder, ring, rotation & probe tests
    │   ├── config/                         # 1:1 config tests (index, constants, env, validation, resolvers, builder)
    │   ├── domain/                         # 1:1 domain tests (camera*, status-card, privacy-mask*, station, timers)
    │   ├── overlay/                        # 1:1 yuv-canvas, card-renderer, privacy-painter, snapshot-cache & themes
    │   ├── media/                          # 1:1 ffmpeg-args, encoder & decoder tests
    │   └── services/                       # 1:1 eufy/*, frigate-*, go2rtc, mask-*, http-*, orchestrator/* tests
    ├── integration/                        # IT-01..IT-04.test.js: 1:1 real-ffmpeg & HTTP/startup suite (INTEGRATION.md)
    ├── acceptance/                         # AT-01..AT-20.test.js & helpers/scenario-driver.js (ACCEPTANCE.md)
    ├── regression/                         # RT-01..RT-76-slug.test.js & helpers/offline-recovery.js (REGRESSION.md)
    └── performance/                        # PT-01..PT-36.perf.js, run.js, compare.js & helpers/ (PERFORMANCE.md)
```

### Modular Dependency Flow

Data and dependencies flow top-down from `src/app.js` through `services/*` (`stream-orchestrator` -> `eufy-client`,
`frigate-client`; `http-server` -> `eufy-client`; `frigate-client` -> `ha-notifier`) into `media/*` and `overlay/*`,
down to `domain/*`, `config/*`, and `logger.js` with zero circular `require()` dependencies:

```text
                                 ┌──────────────────────┐
                                 │      src/app.js      │  (Composition Root & Signal Hooks)
                                 └──────────┬───────────┘
                                            │
        ┌───────────────────┬───────────────┼───────────────┬────────────────┐
        ▼                   ▼               ▼               ▼                ▼
┌───────────────┐ ┌────────────────────┐ ┌───────────┐ ┌──────────────────┐ ┌─────────────┐
│  http-server  │ │stream-orchestrator │ │eufy-client│ │  frigate-client  │ │ ha-notifier │  (Service Layer)
└───────┬───────┘ └─────────┬──────────┘ └─────┬─────┘ └────────┬─────────┘ └──────┬──────┘
        │                   │                  │                │                  │
        │                   ├──────────────────┴────────┐       │                  │
        │                   ▼                           ▼       │                  │
        │            ┌─────────────┐             ┌─────────────┐│                  │
        │            │ media/*     │             │ overlay/*   ││                  │  (Media & Overlay Layer)
        │            │ (enc / dec) │             │ (card / yuv)││                  │
        │            └──────┬──────┘             └──────┬──────┘│                  │
        │                   │                           │       │                  │
        └───────────────────┴──────────────┬────────────┴───────┴──────────────────┘
                                           ▼
                              ┌─────────────────────────┐
                              │ domain/* (camera, card, │  (Domain & Foundation Layer)
                              │ telemetry, backfill)    │
                              │ config/* / logger/trace │
                              └─────────────────────────┘
```

### Strict Finite State Machines & Builders

Every transition across all four FSMs logs `[DEBUG] - [camera] [NEXT_STATE] <machine> state: <prev> -> <next>
(<reason>)`, and stateful scopes (`{name, state}`, `Camera`, `BackfillJob` via `getLogScope()`) prefix
`[camera] [STATE]`.

- **Camera Session FSM (`SESSION_STATES`, `ALLOWED_SESSION_TRANSITIONS`, `canTransitionSession`, `transitionTo`):**
  Governs `getSessionState()` across `IDLE | COOLDOWN -> WAKING_RTSP | WAKING_P2P -> STREAMING_LIVE (<-> WAKING_RTSP) ->
COOLDOWN | IDLE` (plus `WAKING_* -> COOLDOWN | IDLE` and `COOLDOWN -> IDLE`) for live sessions and
  `IDLE | COOLDOWN -> HANDSHAKING_BACKFILL -> PLAYING_BACKFILL (-> DRAINING_BACKFILL_TAIL) -> IDLE` for backfill
  downloads in `SessionLifecycle.transitionTo()`.
- **BackfillJob Lifecycle FSM (`BACKFILL_STATES`, `ALLOWED_BACKFILL_TRANSITIONS`, `canTransitionBackfill`):**
  Encapsulates `matchedClips` and validates `RECORDING -> SETTLING | READY_TO_QUERY -> MATCHED -> DOWNLOADING ->
COMPLETED | EXPIRED` (plus `SETTLING -> RECORDING`, `DOWNLOADING -> MATCHED | READY_TO_QUERY`, and `* -> EXPIRED`).
- **Frigate Event Filing FSM (`FRIGATE_EVENT_STATES`):** Tracks external event creation across `IDLE -> QUEUED ->
WAITING_SNAPSHOT -> COOLDOWN -> IDLE | QUEUED` (plus `QUEUED | WAITING_SNAPSHOT -> IDLE` aborts).
- **Decoder Backpressure FSM (`DECODER_STATES`):** Tracks per-session FFmpeg decoders across `DETACHED -> HANDSHAKING
-> DECODING (<-> PAUSED_BACKPRESSURE) -> FLUSHING_EOF -> DETACHED` (see [media-pipeline.md](media-pipeline.md)).
- **Immutable Value Objects & Builders (`Object.freeze`):** Startup and API payload helpers (`resolveCameraConfig`,
  `buildCardLayout`, `buildCameraConfigSummary`, `buildConfigPayload`, `buildStatusPayload`), `CameraCapabilities`,
  config/HUD/status builders (`BridgeConfigBuilder`, `DebugHudBuilder`, `HudRowBuilder`, `CameraStatusBuilder`),
  `COLOR_*` palettes, `BackfillJob` clips, `WakeRequest`, `SessionAttempt`, and `FfmpegArgsBuilder` all return frozen
  objects.
- **Encapsulated Contexts, Async Guards & Spec Tables:** Mutable WS and orchestrator state live inside `EufyWsSession`
  and `OrchestratorContext` behind thin facades (`eufy-client.js`, `stream-orchestrator.js`); timers and backoff use
  `ManagedTimer` and `computeBackoffMs`; property syncs use `runEpochGuardedSync`; upstream health and warning dedup use
  `UpstreamHealthTracker` and `EpisodeLogGate` ([upstream-integrations.md](upstream-integrations.md)); wakes use
  `SessionAttempt` and `callStartLivestreamGuarded`; and channels, option warnings, viewer blocks, DB keys, and HTTP
  routes run over frozen `*_SPECS` / `*_RULES` / `*_GUARDS` tables.
- **Wire-Boundary Narrowers & Strict Typing (`scripts/tsconfig.json`):** Untrusted `unknown` YAML, HTTP JSON, and WS
  payloads narrow once at I/O boundaries via pure type guards and discriminated result parsers, enabling `tsc` with
  `"strict": true` and zero JSDoc `*`/`any` wildcards across `src/`, `scripts/`, and `test/**/*.js` (including
  `test/performance/` and `test/acceptance/`).
- **Aggregate Encapsulation & Sub-Model Getters:** `Camera` and its composed domain sub-models encapsulate internal
  fields behind domain methods. Cross-sub-model coordination lives on `Camera` itself (`coordinator` never gets a
  getter), while single-subsystem callers reach composed sub-models via typed read-only getters (`getSession()`,
  `getFrames()`, `getTelemetry()`, `getCard()`, `getEventFiling()`, `getBackfill()`) without adding single-statement
  `this.<member>.<method>(...)` pass-through wrappers.
- **Disjoint `*T-NN` Catalogs & `1:1` Unit Mirroring (`scripts/check-docs.js`):** Cataloged test/benchmark suites use
  2-char `*T-NN` IDs (`AT-01..AT-20`, `IT-01..IT-04`, `RT-01..RT-76`, `PT-01..PT-36`; slugless except
  `RT-NN-slug.{md,test.js}`), disjoint from 1-char brain/audit/spine IDs (`R-NN`, `F-NN`, `G-N`, `C-N`, `S-NN`), while
  `test/unit/<rel>.test.js` mirrors `src/<rel>.js` `1:1` with no ID prefix.

### Tested Hardware Stack

- **Station:** Eufy HomeBase 3 (S380) (`T8030`, fw `3.8.7.4`, hw `V05`) + Video Doorbell Dual Chime (`T8023`, fw
  `3.3.2.2m_0.1`, hw `P0`)
- **Cameras:** Eufy Video Doorbell E340 Dual (`T8214`, fw `3.2.7.2`, hw `P2`) and two eufyCam S300 (eufyCam 3C)
  (`T8161`, fw `3.4.3.0`, hw `P1`)
- **Runtime:** Multi-stage `node:22-alpine3.23` container under `Podman` Quadlet, using `Mesa 25.2+`
  (`mesa-va-gallium`), `tini` as `PID 1`, non-root `node` user (`UID 1000`), default `128 MB` V8 `old_space` ceiling
  (`NODE_OPTIONS="--max-old-space-size=128"`), `ffmpeg`, `go2rtc`, `Frigate 0.18`, and `eufy-security-ws` (API schema
  `21`).
