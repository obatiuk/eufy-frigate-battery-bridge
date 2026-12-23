# Architecture

Read when: adding a module, moving code between layers, or touching a state machine.
Related: [stream-lifecycle.md](stream-lifecycle.md), [media-pipeline.md](media-pipeline.md),
[upstream-integrations.md](upstream-integrations.md), [adapter-eufy-ws.md](adapter-eufy-ws.md),
[adapter-eufy-sdk.md](adapter-eufy-sdk.md), [config-modes.md](config-modes.md).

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
├── scripts/                                # check-docs/layers/commit-msg, trace-tool, test-reporter & lint/ts
├── deploy/
│   ├── Dockerfile                          # Multi-stage node:22-alpine3.23 build → alpine:3.23 runtime
│   ├── config.schema.json                  # JSON Schema (Draft-07) for IDE validation & autocompletion
│   ├── config.example.minimal.yaml         # Minimal configuration example
│   ├── config.example.full.yaml            # Full configuration example with all options
│   ├── docker-compose.example.eufy-ws.yml  # Example Compose file for eufy-security-ws
│   ├── docker-compose.example.eufy-sdk.yml # Example Compose file for ha-eufy-sdk-bridge
│   └── examples/mask-detector/             # Experimental Layer 2 YOLO-World sidecar example
├── src/
│   ├── app.js                              # Thin process entrypoint invoking app/{wiring,bootstrap,shutdown}.js
│   ├── app/                                # Static wiring, startup bootstrap & bounded SIGTERM shutdown drain
│   ├── infra/                              # config/, logger, timers, upstream-health, ffmpeg-args,
│   │                                       # service-versions, trace/, snapshot-cache.js
│   ├── domain/
│   │   ├── camera.js                       # Camera aggregate root composing 17 encapsulated sub-models
│   │   ├── camera/                         # states, frame-pipeline, stream-session, decoder-link,
│   │   │                                   # hold-window, backfill-{state,playback}, debug-hud{,-format},
│   │   │                                   # camera-{policies,summaries,config-summary,wake-responses},
│   │   │                                   # audio-queue, session-{attempt,lifecycle},
│   │   │                                   # frigate-{activity,event-filing}, hardware-trigger-ledger,
│   │   │                                   # idle-radio-guard, offline-state, viewer-set, wake-scheduler.js
│   │   └── *.js                            # {backfill-job,frigate-states,link-outage,mask-states,ptz,
│   │                                       # station,status-card,telemetry,telemetry-visuals}.js
│   ├── overlay/                            # yuv-canvas, {ui,card}-glyphs, card-renderer, themes/,
│   │                                       # privacy-{debug,frost,geometry,painter}.js
│   ├── media/                              # encoder/ (frame-pump, hwaccel, supervisor, tickers),
│   │                                       # decoder/ (p2p-decoder, rtsp-decoder)
│   ├── detection/                          # geometry, guards, scene-change-gate, locators/, ui/,
│   │                                       # {box-store,mask-matching,tracker,probe-runner}.js
│   ├── adapters/                           # eufy/{contract,eufy-ws/*,eufy-sdk/*}, frigate/*,
│   │                                       # go2rtc/viewers, notifier/*
│   ├── api/                                # http-server, payloads, responses, routes/{wake,masks,ptz,onvif-soap}.js
│   └── session/                            # context, wake, arbitrator, backfill, event-router, ptz,
│                                           # {livestream,download}-events.js, housekeeping, manager, index
└── test/
    ├── helpers/                            # async, fresh-modules, media/service mocks, session-ports,
    │                                       # test-env
    ├── unit/                               # 1:1 src/ unit suite (0 subprocesses/sockets) & helpers/
    ├── integration/                        # IT-01..IT-06.test.js: real ffmpeg & loopback HTTP/ONVIF (INTEGRATION.md)
    ├── acceptance/                         # AT-01..AT-20.test.js & helpers/{scenario-driver,sdk-scenario-backend}.js
    ├── regression/                         # RT-01..RT-89-slug.test.js & helpers/offline-recovery.js (REGRESSION.md)
    └── performance/                        # PT-01..PT-36.perf.js, run.js, compare.js & helpers/ (PERFORMANCE.md)
```

### Modular Dependency Flow

Runtime `require(...)` and JSDoc `import(...)` dependencies follow a closed, acyclic allowlist layer matrix
(`ALLOWED_LAYER_DEPS`, same-layer imports allowed subject to `SLICE_ORDER`, unclassified files and unresolved relative
`require(...)` or JSDoc `import(...)` specifiers rejected), an empty `TRANSITION_ALLOWLIST` (`0` remaining transition
edges, plus `checkJsdocLayerBoundaries` enforcing `ALLOWED_LAYER_DEPS` and adapter containment across JSDoc
`import(...)` with `0` allowlist exemptions; `adapters/eufy/{eufy-ws,eufy-sdk}/*` are contained to `adapters/eufy/**`
and `root`),
`adapters/frigate/*` isolation from `notifier` and `go2rtc`, runtime `Camera` sub-model encapsulation (outside
`domain/camera.js` and `domain/camera/*`, only `domain/camera/states.js` and `domain/camera/frame-pipeline.js` may be
`require`d), a shrinking `750` non-comment, non-blank code-line ratchet (`MAX_CODE_LINES`, `CODE_LINE_ALLOWLIST`), and
shrinking exact-count `HOOK_ALLOWLIST` (`configure*Hooks`), `MODULE_LET_ALLOWLIST` (module-level `let`), and
`STATEFUL_SINGLETON_ALLOWLIST` (`new Map()`/`Set()`, `ManagedTimer`, `UpstreamHealthTracker`, `EpisodeLogGate`,
`*Context`, `*Session`) ratchets outside `src/app/` enforced by `scripts/check-layers.js` (`make layers-check`):

| From                       | May import                   |
| :------------------------- | :--------------------------- |
| `root` (`app.js`, `app/*`) | every layer                  |
| `session`                  | `domain`, `infra`            |
| `api`                      | `domain`, `infra`            |
| `detection`                | `overlay`, `domain`, `infra` |
| `media`                    | `overlay`, `domain`, `infra` |
| `overlay`                  | `domain`, `infra`            |
| `adapters`                 | `domain`, `infra`            |
| `domain`                   | `infra`                      |
| `infra`                    | none                         |

- **Intra-Layer Slice Orders (`SLICE_ORDER`, runtime `require(...)` graph, first path segment below the layer with
  `.js` stripped, with `root` resolving `app.js` to `app` and `app/*` below `app/`; lower tiers may not import higher
  tiers, sibling slices in the same tier may not import each other, and unknown slices fail across all `9` layers):**
  - `infra`: `logger`, `timers`, `upstream-health` < `config` < `ffmpeg-args`, `service-versions`, `trace` <
    `snapshot-cache`
  - `domain`: `backfill-job`, `frigate-states`, `link-outage`, `mask-states`, `ptz`, `station`, `status-card`,
    `telemetry-visuals` < `telemetry` < `camera`
  - `overlay`: `yuv-canvas`, `privacy-geometry` < `ui-glyphs`, `privacy-frost`, `privacy-debug` < `card-glyphs`,
    `privacy-painter` < `themes` < `card-renderer`
  - `adapters`: `eufy`, `frigate`, `go2rtc`, `notifier`
  - `media`: `encoder` < `decoder`
  - `detection`: `geometry`, `guards` < `scene-change-gate` < `mask-matching`, `box-store` < `tracker` < `locators`,
    `probe-runner` < `ui` < `index`
  - `session`: `context` < `wake` < `arbitrator` < `backfill` < `livestream-events`, `download-events` < `event-router`
    < `housekeeping` < `ptz` < `manager` < `index`
  - `api`: `responses` < `payloads` < `routes` < `http-server`
  - `root`: `shutdown` < `wiring` < `bootstrap` < `app`
- **Domain & Overlay I/O Purity:** Files in `domain/` and `overlay/` may not `require` `node:fs`, `node:fs/promises`,
  `node:child_process`, `node:net`, `node:http`, `node:https`, `node:dgram`, or `node:worker_threads`.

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
- **Decoder Backpressure FSM (`DECODER_STATES`, `DecoderLink`):** Tracks per-session FFmpeg decoders across
  `DETACHED -> HANDSHAKING -> DECODING (<-> PAUSED_BACKPRESSURE) -> FLUSHING_EOF -> DETACHED` in
  `DecoderLink.transitionTo()` (`StreamSession.getDecoder()`, see [media-pipeline.md](media-pipeline.md)).
- **Immutable Value Objects & Builders (`Object.freeze`):** Startup and API payload helpers (`resolveCameraConfig`,
  `buildCardLayout`, `buildCameraConfigSummary`, `buildConfigPayload`, `buildStatusPayload`), `CameraCapabilities`,
  config/HUD/status builders (`BridgeConfigBuilder`, `DebugHudBuilder`, `HudRowBuilder`, `CameraStatusBuilder`),
  `COLOR_*` palettes, `BackfillJob` clips, `WakeRequest`, `SessionAttempt`, and `FfmpegArgsBuilder` all return frozen
  objects.
- **Encapsulated Contexts, Port Wiring & Spec Tables:** Mutable Eufy and session state live in `EufyWsSession` /
  `EufySdkSession` and `OrchestratorContext` behind concrete adapters (`EufyPlatform` / `EufyWsPlatform` /
  `EufySdkPlatform`, `Notifier` / `HaWebhookNotifier`, `MaskLocator`) wired statically in `src/app/wiring.js`; timers
  and backoff use `ManagedTimer` and `computeBackoffMs`;
  property syncs use `runEpochGuardedSync`; upstream health and warning dedup use `UpstreamHealthTracker` and
  `EpisodeLogGate` ([upstream-integrations.md](upstream-integrations.md)); wakes use `SessionAttempt` and
  `callStartLivestreamGuarded`; and channels, option warnings, viewer blocks, DB keys, and HTTP routes run over frozen
  `*_SPECS` / `*_RULES` / `*_GUARDS` tables. Session modules reach media, card rendering, and Frigate capabilities only
  through fail-loud injected `media` and `frigate` ports stored on `OrchestratorContext` (`getMedia()`, `getFrigate()`,
  the sole stateful singleton in `src/session/`, owning per-station reconnect timers and the privacy-mask inspector with
  zero `configure*Hooks` or module-level `let` declarations in `src/session/`): `SessionManager.attach()` wires
  adapter/media callbacks via `bind*` port keys (`bindFrigateClientHooks`, `bindFrigateMasksHooks`, `go2rtc`
  `bindViewerHooks`, `bindDecoderStopHandler`, `bindRtspDropHandler`, `bindEncoderHooks`), and `src/session/context.js`
  owns the self-contained JSDoc port contracts so higher `session` slices import port types strictly downward from
  `./context`. In `src/api/`, `wireServices()` injects an immutable `StatusSources` port via `setStatusSources()`
  (`isEufyReady`, `isEufyTelemetryLoaded`, `isFrigateConnected`, `getCameraPrivacyMaskSyncSummary`, `isGo2rtcConnected`,
  defaulting to `DISCONNECTED_STATUS_SOURCES` before service wiring while keeping `buildConfigPayload` pure) so HTTP
  endpoints read upstream health without importing `src/adapters/*`.
- **Wire-Boundary Narrowers & Strict Typing (`scripts/tsconfig.json`):** Untrusted `unknown` YAML, HTTP JSON, and WS
  payloads narrow once at I/O boundaries via pure type guards and discriminated result parsers, enabling `tsc` with
  `"strict": true` and zero JSDoc `*`/`any` wildcards across `src/`, `scripts/`, and `test/**/*.js` (including
  `test/performance/` and `test/acceptance/`).
- **Aggregate Encapsulation & Composed Sub-Models:** `Camera` and its composed domain sub-models encapsulate internal
  fields behind domain methods. Cross-sub-model coordination lives on `Camera` itself (`coordinator` never gets a
  getter), while single-subsystem callers reach composed sub-models via typed read-only getters (`getSession()`,
  `getFrames()`, `getTelemetry()`, `getCard()`, `getEventFiling()`, `getBackfill()`, `getPtz()`) without adding
  single-statement
  `this.<member>.<method>(...)` pass-through wrappers. Within `Camera`, `StreamSession` (`getSession()`) composes
  `DecoderLink` (`getDecoder()`, decoder backpressure FSM, A/V packet queues, and spawn retry state) and `HoldWindow`
  (`getHold()`, motion/viewer hold timestamps, additive half-hold extensions, and `end_early` clear shortening);
  `BackfillState` (`getBackfill()`) composes `BackfillPlayback` (`getPlayback()`, decoded frame buffering, `30`/`10`
  backpressure watermarks, VFR decimation, and wallclock pacing); and `Telemetry` (`getTelemetry()`) composes
  `LinkOutageTracker` (`src/domain/link-outage.js`) for `offline_grace_secs` outage tracking.
- **Disjoint `*T-NN` Catalogs & `1:1` Unit Mirroring (`scripts/check-docs.js`):** Cataloged test/benchmark suites use
  2-char `*T-NN` IDs (`AT-01..AT-20`, `IT-01..IT-06`, `RT-01..RT-89`, `PT-01..PT-36`; slugless except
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
  `21`; `ha-eufy-sdk-bridge >= 0.8.0` adapter pending live verification).
