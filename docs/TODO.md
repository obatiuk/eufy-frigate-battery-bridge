# TODO

## Open

Work order inside each section is suggested priority. Follow strict TDD (`Red -> Green -> make check`) for every code
item and never weaken a locked `AT-*` test. Cite functions and classes, not line numbers (they drift); find them with
`grep`.

- [A. Domain architecture and acceptance suite](#a-domain-architecture-and-acceptance-suite) - `AT-01..AT-19` boundary
  modernization, encapsulated sub-model getters, and `Camera` / `CameraCoordinator` consolidation
- [B. Security and HTTP API](#b-security-and-http-api) - optional Bearer token auth, `POST` `Content-Type` check, and
  port exposure docs
- [C. Configuration](#c-configuration) - dedicated default and clamp constants in `BridgeConfigBuilder`

### A. Domain architecture and acceptance suite

- [ ] Eliminate `Camera` pass-through boilerplate, legacy `WakeAdapters` overloads, and `CameraCoordinator` duplication
  - After pushing/tagging the current baseline, execute in three independent TDD slices (with explicit approval before
    editing locked `test/acceptance/AT-NN.test.js` suites while keeping `1:1` literal assertion parity with
    `docs/acceptance/AT-NN.md`):
  - **1. Modernize `AT-01..AT-19` boundaries & enable full `strict: true`:** Replace 4-to-8 positional calls and
    white-box state mutators in `test/acceptance/AT-01..AT-19.test.js` with current options objects and public entry
    points, delete the `19` legacy positional normalizers in `WakeAdapters` (`src/domain/camera/wake-scheduler.js`) and
    `shouldWriteEncoderFrame` (`src/media/encoder.js`), prune the `55` `AT-*`-only wrappers from `Camera`, and remove
    `"exclude": ["../test/acceptance/*.test.js"]` from `scripts/tsconfig.json`.
  - **2. Expose encapsulated sub-model getters over 1-line `Camera` wrappers:** Expose typed sub-model getters on
    `Camera` (`getFrames()`, `getTelemetry()`, `getCard()`, `getEventFiling()`, `getSession()`, `getBackfill()`) while
    keeping sub-model fields locked by `ENCAPSULATED_DOMAIN_MODELS` in `test/camera-coupling.test.js`, route
    single-subsystem callers (`encoder.js`, `decoder.js`, `telemetry-sync.js`, `frigate-client.js`, `frigate-masks.js`,
    `card-renderer.js`, `backfill-queue.js`) directly to those models, and delete `150-200` single-caller pass-throughs.
  - **3. Consolidate `CameraCoordinator` back into `Camera`:** Once `src/domain/camera.js` sits well below `max-lines`,
    fold `CameraCoordinator`'s mirrored sub-model references, scalar config copies, and bidirectional `cam <->
coordinator` delegation (`src/domain/camera/camera-coordinator.js`) back into `Camera`.

### B. Security and HTTP API

- [ ] Add optional `BRIDGE_HTTP_TOKEN` authentication and `POST` `Content-Type` validation
  - `http-server.js` listens on `0.0.0.0` inside the container without authentication (while
    `deploy/docker-compose.example.yml` binds `127.0.0.1:8080:8080` on the host), and `POST /api/wake` accepts non-JSON
    `Content-Type` headers when a request body is present.
  - Add optional `BRIDGE_HTTP_TOKEN` Bearer auth covering `/api/*` (keeping `/healthz` and `/health` unauthenticated for
    container liveness probes), require `Content-Type: application/json` when `POST /api/wake` carries a body, and
    document `BRIDGE_HTTP_TOKEN` and host loopback binding in `README.md`.

### C. Configuration

- [ ] Give global timer options dedicated default and max constants in `BridgeConfigBuilder` (low)
  - `BridgeConfigBuilder.withTimersAndArbitration()` (`src/config/builder.js`) borrows unrelated constants that happen
    to share values today (for example `DEFAULT_VIEW_MAX_SECS` and `MAX_HOLD_SECS` for `telemetry_poll_secs`,
    `MAX_EVENT_SECS` for `view_cooldown_secs`, `MAX_RECORDING_CLIP_SECS` for `backfill_delay_secs`, and
    `MAX_RETRIGGER_INTERVAL_SECS` for `snapshot_capture_delay_secs`), so changing one option's default or bound would
    silently alter another.
