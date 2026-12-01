# TODO

## Open

Work order inside each section is suggested priority. Follow strict TDD (`Red -> Green -> make check`) for every code
item and never weaken a locked `AT-*` test. Cite functions and classes, not line numbers (they drift); find them with
`grep`.

- [Security and HTTP API](#security-and-http-api) - optional Bearer token auth, `POST` `Content-Type` check, and port
  exposure docs
- [Configuration](#configuration) - dedicated default and clamp constants in `BridgeConfigBuilder`

### Security and HTTP API

- [ ] Add optional `BRIDGE_HTTP_TOKEN` authentication and `POST` `Content-Type` validation
  - `http-server.js` listens on `0.0.0.0` inside the container without authentication (while
    `deploy/docker-compose.example.yml` binds `127.0.0.1:8080:8080` on the host), and `POST /api/wake` accepts non-JSON
    `Content-Type` headers when a request body is present.
  - Add optional `BRIDGE_HTTP_TOKEN` Bearer auth covering `/api/*` (keeping `/healthz` and `/health` unauthenticated for
    container liveness probes), require `Content-Type: application/json` when `POST /api/wake` carries a body, and
    document `BRIDGE_HTTP_TOKEN` and host loopback binding in `README.md`.

### Configuration

- [ ] Give global timer options dedicated default and max constants in `BridgeConfigBuilder` (low)
  - `BridgeConfigBuilder.withTimersAndArbitration()` (`src/config/builder.js`) borrows unrelated constants that happen
    to share values today (for example `DEFAULT_VIEW_MAX_SECS` and `MAX_HOLD_SECS` for `telemetry_poll_secs`,
    `MAX_EVENT_SECS` for `view_cooldown_secs`, `MAX_RECORDING_CLIP_SECS` for `backfill_delay_secs`, and
    `MAX_RETRIGGER_INTERVAL_SECS` for `snapshot_capture_delay_secs`), so changing one option's default or bound would
    silently alter another.
