# Architecture

Read when: adding a module, moving code between layers, or touching a state machine.
Related: [stream-lifecycle.md](stream-lifecycle.md), [media-pipeline.md](media-pipeline.md),
[upstream-integrations.md](upstream-integrations.md), [config-modes.md](config-modes.md).

## Repository layout

```text
.
├── Makefile                                # Hermetic .venv Node.js toolchain, tsc, knip, eslint, prettier, node:test & Podman build
├── package.json                            # Project metadata, dependencies, knip & prettier config
├── README.md                               # User-friendly setup guide, mode selector & configuration reference
├── AGENTS.md                               # Always-loaded rules, doc map and routing rules (under 8 KB)
├── CHANGELOG.md                            # Finished work, newest first
├── .github/workflows/release.yml           # GitHub Actions CI checks, :dev image on main/master, :v* + :latest on tags
├── .agents/skills/                         # Project skill bridge-change-workflow (procedures)
├── docs/                                   # Topic docs, ACCEPTANCE.md, REGRESSION.md, TODO.md, acceptance/, regression/, images/
├── scripts/                                # check-docs.js, check-commit-msg.js, eslint.config.js, eslint-suppressions.json, tsconfig.json, js-yaml.d.ts
├── deploy/
│   ├── Dockerfile                          # Multi-stage node:22-alpine3.23 test/build -> alpine:3.23 runtime (/app/)
│   ├── config.schema.json                  # JSON Schema (Draft-07) for IDE validation & autocompletion
│   ├── config.example.minimal.yaml         # Minimal configuration example
│   ├── config.example.full.yaml            # Full configuration example with all options
│   └── docker-compose.example.yml          # Example Docker Compose deployment
├── src/
│   ├── app.js                              # Application composition root, wiring & signal handlers
│   ├── logger.js                           # Structured Alloy/Loki logger & ICU-free local ISO timestamps
│   ├── config/
│   │   ├── index.js                        # Frozen startup cfg singleton & unified public configuration exports
│   │   ├── constants.js                    # Schema key sets, frozen enums, priority tiers, colors, bounds & clampNum
│   │   ├── camera-config.js                # CameraConfig value object, CameraCapabilities, identity & RTSP helpers
│   │   ├── env.js                          # Env endpoints, runtime vars, ${ENV_VAR} expansion & build metadata
│   │   ├── validation.js                   # Single-pass YAML schema validation & config file loader
│   │   ├── resolvers.js                    # Mode, timer, card, telemetry & Power Manager resolvers + ignored warnings
│   │   └── builder.js                      # Fluent BridgeConfigBuilder & CameraConfigBuilder producing frozen configs
│   ├── domain/
│   │   ├── camera.js                       # Camera aggregate root composing StatusCard, Telemetry & coordinator
│   │   ├── camera/
│   │   │   ├── states.js                   # Session, Frigate event & decoder FSM enums and transition maps
│   │   │   ├── camera-coordinator.js       # CameraCoordinator: cross-sub-model coordination & pure CQS queries
│   │   │   ├── camera-summaries.js         # CameraConfigSummaryBuilder, CameraStatusBuilder & pure projections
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
│   │   │   ├── wake-scheduler.js           # WakeRequest, WakeScheduler & AT-* boundary option normalizers
│   │   │   ├── stream-session.js           # StreamSession & SessionAttempt: holds/caps, probes, watchdogs & decoder FSM
│   │   │   └── backfill-state.js           # BackfillState: pending/queued/active BackfillJobs, clip queues & playback counters
│   │   ├── status-card.js                  # StatusCard model & CardLayoutBuilder (layout, theme flags & Frigate mask)
│   │   ├── station.js                      # Station & StationRegistry: P2P slot locks, wake/query pacing, recovery & summaries
│   │   ├── timers.js                       # ManagedTimer (.unref() lifecycle) & computeBackoffMs backoff helper
│   │   ├── telemetry.js                    # Telemetry model (sensor state, Eufy property parsing, low-battery rules)
│   │   ├── telemetry-visuals.js            # Pure resolvers: charging state, Wi-Fi tiers & 6-color status/battery/temp
│   │   └── backfill-job.js                 # BackfillJob model (.zxvideo record parser & time-window matcher)
│   ├── overlay/
│   │   ├── yuv-canvas.js                   # Low-level YUV420p drawing, crystal/HUD surfaces & box blur
│   │   ├── ui-glyphs.js                    # Embedded Lucide contour icon sprites, clock hands & minimal primitives
│   │   ├── card-glyphs.js                  # Shared glyph slot painters (status, battery, Wi-Fi, thermometer, clock)
│   │   ├── card-renderer.js                # Card orchestration: asleep/waking/busy frames & live overlays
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
│       ├── api-payloads.js                 # ConfigPayloadBuilder & StatusPayloadBuilder for /api/config & /api/status
│       ├── ha-notifier.js                  # Home Assistant webhook notification client
│       ├── http-server.js                  # Built-in HTTP server (/api/wake/:cameras, /api/config, /api/status & /healthz)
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
    ├── camera-coupling.test.js             # Type-checked guard: zero Camera field access in src/ or test/ outside camera.js
    ├── logger.test.js                      # Structured Alloy/Loki logger & timestamp formatting tests (mirrors src/logger.js)
    ├── reporter.js / reporter.test.js      # Concise node:test reporter (fails skipped/todo/empty runs)
    ├── test-hygiene.test.js                # Enforces no fixed waits, isolated test-env, <=2100 lines, package mirror & 1:1 suites
    ├── helpers/                            # acceptance-harness.js, async.js, card-frames.js, fixtures.js, *-mocks.js, test-env.js
    ├── scripts/                            # check-docs.test.js & check-docs-regression.test.js (docs budget, parity & release checks)
    ├── config/                             # config, env, resolvers & modules tests (mirrors src/config/*)
    ├── domain/                             # camera, status-card, station, timers, telemetry, telemetry-visuals & backfill-job tests
    │   └── camera/                         # coordinator, summaries, frame-pipeline, frigate-activity, idle-radio-guard & FSM tests
    ├── overlay/                            # card-renderer & snapshot-cache tests (mirrors src/overlay/*)
    ├── media/                              # encoder & decoder tests (mirrors src/media/*)
    ├── services/                           # eufy-client, frigate-client, http-server, service-versions, orchestrator & wake tests
    │   ├── eufy/                           # modules.test.js for ws-transport, telemetry-sync & station-recovery (mirrors src/services/eufy/*)
    │   └── orchestrator/                   # modules.test.js for context, wake, arbitration, backfill-queue, event-router & housekeeping
    ├── acceptance/                         # AT-01..AT-19.test.js: locked 1:1 acceptance suite mirroring docs/acceptance/AT-NN.md
    └── regression/                         # NN-slug.test.js: 1:1 per-case regression suite mirroring docs/regression/NN-slug.md
```

### Modular Dependency Flow

Data and dependencies flow top-down from the composition root (`src/app.js`) through `services/*` (where
`stream-orchestrator` also calls `eufy-client` and `frigate-client`, `http-server` reads `eufy-client` readiness, and
`frigate-client` calls `ha-notifier`) into `media/*` and `overlay/*`, down to `domain/*`, `config/*`, and
`logger.js` with zero circular `require()` dependencies:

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
                              │ config/* / logger.js    │
                              └─────────────────────────┘
```

### Strict Finite State Machines & Builders

Every state change across all four state machines logs `[DEBUG] - [camera] [NEXT_STATE] <machine> state: <prev> ->
<next> (<reason>)`, and every log line for a stateful scope (`{name, state}`, `Camera`, or `BackfillJob` via
`getLogScope()`) prefixes `[camera] [STATE]`.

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
- **Immutable Value Objects & Builders (`Object.freeze`):** Startup resolvers, `CameraCapabilities`,
  `CameraConfigBuilder`, `BridgeConfigBuilder`, `COLOR_*` palettes, `BackfillJob` clip descriptors,
  `CardLayoutBuilder`, `DebugHudBuilder`, `HudRowBuilder`, `CameraConfigSummaryBuilder`, `CameraStatusBuilder`,
  `ConfigPayloadBuilder`, `StatusPayloadBuilder`, `WakeRequest`, `SessionAttempt` (`cam.captureSessionAttempt()`), and
  `FfmpegArgsBuilder` all return frozen value objects.
- **Encapsulated Contexts, Shared Async Guards & Declarative Spec Tables:** Mutable Eufy WebSocket/RPC/property-sync and
  stream orchestrator/housekeeping state live inside explicit `EufyWsSession` and `OrchestratorContext` instances wired
  once in `eufy-client.js` and `stream-orchestrator.js` behind thin module delegates; background timeouts, intervals,
  and retry curves route through `ManagedTimer` and `computeBackoffMs` (`src/domain/timers.js`); hardware property
  syncs use `runEpochGuardedSync`; upstream health and bounded warning deduplication use `UpstreamHealthTracker` and
  `EpisodeLogGate` ([upstream-integrations.md](upstream-integrations.md)); multi-step wakes use `SessionAttempt` and
  `callStartLivestreamGuarded`; and detection channels, ignored-option warnings, viewer blocks, DB keys, and HTTP
  routes execute over frozen tables (`DETECTION_CHANNEL_SPECS`, `IGNORED_*_OPTION_RULES`, `VIEWER_BLOCKER_GUARDS`,
  `RECORD_KEY_SPECS`, `HTTP_ROUTE_SPECS`).
- **Pure Wire-Boundary Narrowers & Strict Static Typing (`scripts/tsconfig.json`):** Untrusted `unknown` YAML, HTTP
  JSON, and WebSocket payloads narrow once at I/O boundaries via pure type guards and discriminated result parsers
  (`isConfigRootMapping`, `isCameraConfigEntry`, `parseTelemetryProperties`, `parseWakeParams`,
  `decodeWsJsonObject` / `parseInboundWsMessage`, `parseFrigateEventsResponse`, `parseFrigateCameraMasks`,
  `parseGo2rtcStreamTable`), enabling `tsc` with `"strict": true` and zero JSDoc `*`/`any` wildcards across `src/`,
  `scripts/`, and unlocked `test/**/*.js` (`test/acceptance/*.test.js` stays excluded as locked specification suites).

### Tested Hardware Stack

- **Station:** Eufy HomeBase 3 (S380) (`T8030`, fw `3.8.7.4`, hw `V05`) + Video Doorbell Dual Chime (`T8023`, fw
  `3.3.2.2m_0.1`, hw `P0`)
- **Cameras:** Eufy Video Doorbell E340 Dual (`T8214`, fw `3.2.7.2`, hw `P2`) and two eufyCam S300 (eufyCam 3C)
  (`T8161`, fw `3.4.3.0`, hw `P1`)
- **Runtime:** Multi-stage `node:22-alpine3.23` container under `Podman` Quadlet, using `Mesa 25.2+`
  (`mesa-va-gallium`), `tini` as `PID 1`, non-root `node` user (`UID 1000`), default `128 MB` V8 `old_space` ceiling
  (`NODE_OPTIONS="--max-old-space-size=128"`), `ffmpeg`, `go2rtc`, `Frigate 0.18`, and `eufy-security-ws` (API schema
  `21`).
